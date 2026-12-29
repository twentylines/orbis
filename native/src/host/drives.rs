//! Drive health from smartctl. Only someone looking causes a check, and a check never wakes a sleeping drive.

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::json::Json;

use super::nvme;
use super::packages::refuse;
use super::sample::{self, Latest, SAFE, Sample};

const SHOWN: usize = 32;
const ANSWER: usize = 2 << 20;
const WEEK: Duration = Duration::from_secs(7 * 86_400);
const TOOLS: [&str; 3] = ["/usr/sbin/smartctl", "/usr/bin/smartctl", "/sbin/smartctl"];

/// How to reach a drive: its device, the driver a scan reports and the driver that works.
type Target = (String, String, String);
type Looked = (Value, Option<Target>);
type Tool = Box<dyn Fn(&[&str]) -> io::Result<Value> + Send + Sync>;

const AWAKE: [&str; 3] = ["-j", "-n", "standby,3,5"];
/// What changes and what a person looks at. A hard disk answers this in half the time of everything.
const QUICK: [&str; 6] = ["-i", "-H", "-A", "-c", "-l", "selftest"];
/// The long logs of a drive change slowly.
const LOGS: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
struct State {
    missing: bool,
    targets: HashMap<String, Target>,
    last: Vec<Value>,
    /// Everything a drive said, by its device.
    logs: HashMap<String, (Instant, Value)>,
    wanted: Vec<Target>,
    tested: Option<Instant>,
    busy: bool,
}

pub struct Drives {
    history: PathBuf,
    saved: PathBuf,
    blocks: PathBuf,
    command: Tool,
    state: Mutex<State>,
    sample: Arc<Sample>,
    deep: Arc<Sample>,
}

fn number(value: &Value, low: f64, high: f64) -> Value {
    let inside = value.as_f64().is_some_and(|number| (low..=high).contains(&number));
    if inside { value.clone() } else { Value::Null }
}

fn count(value: &Value) -> Value {
    number(value, 0.0, SAFE as f64)
}

fn some(value: Value) -> Option<Value> {
    (!value.is_null()).then_some(value)
}

fn plain(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(false) => String::new(),
        Value::String(text) => text.clone(),
        Value::Number(number) if number.as_f64() == Some(0.0) => String::new(),
        Value::Array(_) | Value::Object(_) => String::new(),
        other => other.to_string(),
    }
}

fn text(value: &Value, fallback: &str, limit: usize) -> String {
    let line = sample::line(&plain(value), limit);
    if line.is_empty() { fallback.to_owned() } else { line }
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// The first of several tables that holds anything.
fn first<'a>(tables: &[&'a Value]) -> &'a [Value] {
    tables
        .iter()
        .map(|table| rows(table))
        .find(|rows| !rows.is_empty())
        .unwrap_or_default()
}

fn grouped(value: f64) -> String {
    let digits = format!("{value:.0}");
    let mut out = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// Matches how earlier versions wrote these values, so a drive keeps its history.
fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::String(text) => {
            for character in Value::from(text.as_str()).to_string().chars() {
                if character.is_ascii() && character != '\u{7f}' {
                    out.push(character);
                } else {
                    for unit in character.encode_utf16(&mut [0; 2]) {
                        out.push_str(&format!("\\u{unit:04x}"));
                    }
                }
            }
        }
        Value::Array(all) => {
            out.push('[');
            for (at, one) in all.iter().enumerate() {
                out.push_str(if at > 0 { ", " } else { "" });
                canonical(one, out);
            }
            out.push(']');
        }
        Value::Object(all) => {
            out.push('{');
            for (at, (key, one)) in all.iter().enumerate() {
                out.push_str(if at > 0 { ", " } else { "" });
                canonical(&Value::from(key.as_str()), out);
                out.push_str(": ");
                canonical(one, out);
            }
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
}

fn given(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Object(all) => !all.is_empty(),
        Value::Array(all) => !all.is_empty(),
        other => !plain(other).is_empty(),
    }
}

/// The first of several places that says anything.
fn told<'a>(first: &'a Value, second: &'a Value) -> &'a Value {
    if given(first) { first } else { second }
}

fn either<'a>(first: &'a Value, second: &'a Value) -> &'a Value {
    if first.is_null() { second } else { first }
}

/// A drive keeps its identity when it moves to another port. The serial number itself never leaves the server.
fn identity(data: &Value, device: &str) -> (String, bool) {
    let serial = if given(&data["serial_number"]) {
        data["serial_number"].clone()
    } else if given(&data["wwn"]) {
        let mut text = String::new();
        canonical(&data["wwn"], &mut text);
        text.into()
    } else {
        Value::Null
    };
    let stable = !serial.is_null();
    let mut material = String::new();
    let last = if stable { serial } else { device.into() };
    canonical(
        &json!([told(&data["model_name"], &data["product"]), last]),
        &mut material,
    );
    (
        format!("drive:{}", crate::package::hex(&Sha256::digest(material)[..12])),
        stable,
    )
}

/// Before 7.4 smartctl cannot start the test of an NVMe drive.
fn old(data: &Value) -> bool {
    let version = |at: usize| data["smartctl"]["version"][at].as_u64();
    version(0).zip(version(1)).is_some_and(|version| version < (7, 4))
}

fn describe(data: &Value, device: &str, at: &str) -> Value {
    let (id, stable) = identity(data, device);
    let nvme = &data["nvme_smart_health_information_log"];
    let ata = &data["ata_smart_data"];
    let table = rows(&data["ata_smart_attributes"]["table"]);
    let table: Vec<&Value> = table.iter().take(64).filter(|row| row["id"].is_i64()).collect();
    let attributes: Vec<Value> = table
        .iter()
        .map(|row| {
            let raw = either(&row["raw"]["string"], &row["raw"]["value"]);
            let raw = if raw.is_number() {
                raw.to_string()
            } else {
                text(raw, "Unavailable", 64)
            };
            json!({
                "id": row["id"], "name": text(&row["name"], "Unavailable", 128), "value": count(&row["value"]),
                "worst": count(&row["worst"]), "threshold": count(&row["thresh"]), "raw": raw,
                "failing": matches!(row["when_failed"].as_str(), Some("now" | "past")),
            })
        })
        .collect();
    // Raw values mean something else for every maker, so only counters with a known name are used.
    let sectors = |id: i64, name: &str| {
        let row = table
            .iter()
            .find(|row| row["id"] == id && plain(&row["name"]).to_lowercase().contains(name));
        row.map_or(Value::Null, |row| count(&row["raw"]["value"]))
    };
    let (pending, reallocated) = (sectors(197, "pending"), sectors(5, "reallocated"));
    let uncorrectable = sectors(198, "uncorrect");
    let media = count(&nvme["media_errors"]);
    let used = either(&data["endurance_used"]["current_percent"], &nvme["percentage_used"]);
    let used = number(used, 0.0, 255.0);
    let spare = number(&nvme["available_spare"], 0.0, 100.0);
    let threshold = number(&nvme["available_spare_threshold"], 0.0, 100.0);

    let mut reasons: Vec<String> = Vec::new();
    let mut say = |text: &str| reasons.push(text.to_owned());
    let passed = data["smart_status"]["passed"].as_bool();
    let reported = given(&data["smart_status"]);
    let code = data["smartctl"]["exit_status"].as_i64().unwrap_or(0);
    let mode = either(&data["power_mode"]["name"], &data["power_mode"]["string"]);
    let mode = plain(mode).to_lowercase();
    let mut health = passed.map_or("unavailable", |passed| if passed { "passed" } else { "failed" });
    let sleeping = (code == 3 && !reported) || mode.starts_with("standby") || mode.starts_with("sleep");
    if sleeping {
        health = "sleeping";
        say("Asleep, and left asleep.");
    } else if code == 5 && !reported {
        health = "unavailable";
        say("The drive does not say if it is asleep, so it was not read.");
    } else if code & 3 != 0 {
        health = "unavailable";
        say("The drive could not be read.");
    } else if health == "failed" {
        say("The drive reports that it is failing.");
    } else if health == "unavailable" {
        say("The drive does not report its health.");
    }
    if code & 8 != 0 && !sleeping && health != "failed" {
        health = "failed";
        say("The drive expects to fail soon.");
    }
    if number(&nvme["critical_warning"], 1.0, 255.0).is_number() {
        health = "failed";
        say("The drive reports a critical warning.");
    }
    if used.as_f64().is_some_and(|used| used >= 100.0) {
        say("The estimated endurance rating has been reached.");
    }
    if spare
        .as_f64()
        .zip(threshold.as_f64())
        .is_some_and(|(spare, least)| spare < least)
    {
        say("Available spare capacity is below the drive threshold.");
    }
    for (value, label) in [
        (&pending, "Pending sectors"),
        (&uncorrectable, "Uncorrectable sectors"),
        (&reallocated, "Reallocated sectors"),
        (&media, "Media/data integrity errors"),
    ] {
        if let Some(value) = value.as_f64().filter(|value| *value > 0.0) {
            say(&format!("{label}: {}.", grouped(value)));
        }
    }
    if attributes.iter().any(|row| row["failing"] == true) {
        say("A SMART attribute has crossed its manufacturer threshold.");
    }
    for (bit, reason) in [
        (4, "Some SMART commands were not supported; readings may be incomplete."),
        (64, "The drive error log contains historical errors."),
        (128, "The self-test log contains a previous failed test."),
    ] {
        if code & bit != 0 {
            say(reason);
        }
    }

    let test = &ata["self_test"];
    let nvme_test = &data["nvme_self_test_log"];
    let operation = &nvme_test["current_self_test_operation"]["value"];
    // A SAS drive numbers its tests, the newest first.
    let scsi: Vec<&Value> = (0..20)
        .map_while(|at| Some(&data[format!("scsi_self_test_{at}").as_str()]).filter(|row| row.is_object()))
        .collect();
    let running = matches!(test["status"]["value"].as_i64(), Some(240..=255))
        || number(operation, 1.0, 15.0).is_number()
        || scsi.first().is_some_and(|row| row["result"]["value"] == 15);
    let old = old(data);
    // Behind a USB adapter smartctl 7.4 reads the log of a drive that can test itself, but does not name the ability.
    let nvme_supported = match data["nvme_optional_admin_commands"]["self_test"].as_bool() {
        Some(able) => able && (!old || device.starts_with("/dev/nvme")),
        None => !old && operation.is_number(),
    };
    // A SAS drive that never tested itself says nothing about it. One that cannot sets a bit.
    let scsi_supported = data["device"]["protocol"] == "SCSI"
        && (!scsi.is_empty()
            || number(&data["scsi_extended_self_test_seconds"], 1.0, SAFE as f64).is_number()
            || (reported && code & 7 == 0));
    let supported = stable && (ata["capabilities"]["self_tests_supported"] == true || nvme_supported || scsi_supported);
    let done = number(&nvme_test["current_self_test_completion_percent"], 0.0, 100.0);
    let remaining =
        some(number(&test["status"]["remaining_percent"], 0.0, 100.0)).or_else(|| Some((100 - done.as_i64()?).into()));

    let logs = &data["ata_smart_self_test_log"];
    let logs = [
        &logs["extended"]["table"],
        &logs["standard"]["table"],
        &nvme_test["table"],
    ];
    let tests: Vec<Value> = first(&logs)
        .iter()
        .chain(scsi.into_iter().filter(|row| row["result"]["value"] != 15))
        .take(10)
        .filter(|row| row.is_object())
        .map(|row| {
            let (result, passed) = if given(&row["status"]) {
                (&row["status"], row["status"]["passed"].as_bool())
            } else if given(&row["result"]) {
                let passed = match row["result"]["value"].as_i64() {
                    Some(0) => Some(true),
                    Some(3..=7) => Some(false),
                    _ => None,
                };
                (&row["result"], passed)
            } else {
                let result = &row["self_test_result"];
                let passed = result["value"].as_i64().and_then(|code| match code {
                    0 => Some(true),
                    5..=7 => Some(false),
                    _ => None,
                });
                (result, passed)
            };
            let kind = told(
                told(&row["type"]["string"], &row["self_test_code"]["string"]),
                &row["code"]["string"],
            );
            json!({
                "type": text(kind, "Unavailable", 128), "status": text(&result["string"], "Unavailable", 128),
                "passed": passed, "hours": count(either(
                    either(&row["lifetime_hours"], &row["power_on_hours"]),
                    &row["power_on_time"]["hours"],
                )),
            })
        })
        .collect();

    let last = tests.iter().find_map(|test| test["passed"].as_bool());
    if last == Some(false) && code & 128 == 0 {
        reasons.push("The last completed self-test failed.".to_owned());
    }

    let log = &data["ata_smart_error_log"];
    let (extended, summary) = (&log["extended"], &log["summary"]);
    let mut errors: Vec<Value> = first(&[&extended["table"], &summary["table"]])
        .iter()
        .take(20)
        .filter(|entry| entry.is_object())
        .map(|entry| {
            json!({
                "summary": text(&entry["error_description"], "ATA error recorded", 256),
                "hours": count(&entry["lifetime_hours"]),
            })
        })
        .collect();
    let nvme_errors = rows(&data["nvme_error_information_log"]["table"]).iter();
    for entry in nvme_errors.take(20 - errors.len()) {
        if number(&entry["error_count"], 1.0, SAFE as f64).is_number() {
            let summary = text(&entry["status_field"]["string"], "NVMe command error recorded", 256);
            errors.push(json!({ "summary": summary, "hours": null }));
        }
    }

    if !reasons.is_empty() && health == "passed" {
        health = "warning";
    }
    let mut temperature = number(
        either(&data["temperature"]["current"], &nvme["temperature"]),
        -100.0,
        300.0,
    );
    if health == "unavailable" {
        // Some adapters answer with a made-up zero.
        if temperature.as_f64() == Some(0.0) {
            temperature = Value::Null;
        }
        if code & 3 == 0 && code != 5 {
            if data["smart_support"]["enabled"] == false {
                reasons.push("SMART is disabled on this drive. Check its settings on the host.".to_owned());
            } else if data["device"]["protocol"] == "SCSI" {
                let hint = "Check SMART on the physical host if this disk is virtual or behind a storage controller.";
                reasons.push(hint.to_owned());
            }
        }
    }
    reasons.truncate(12);
    let model = told(&data["scsi_model_name"], &data["product"]);
    let model = told(&data["model_name"], model);
    let revision = told(&data["scsi_revision"], &data["revision"]);
    let firmware = text(told(&data["firmware_version"], revision), "", 128);
    let blocks = |value: &Value| {
        value
            .as_u64()
            .map(|units| units.saturating_mul(512_000))
            .filter(|bytes| *bytes <= SAFE)
    };
    let polling = &test["polling_minutes"];
    let logged = either(
        &nvme["num_err_log_entries"],
        either(&extended["count"], &summary["count"]),
    );
    json!({
        "id": id, "device": device, "model": text(model, device, 128),
        "firmware": (!firmware.is_empty()).then_some(firmware),
        "protocol": text(&data["device"]["protocol"], "Unknown", 128),
        "capacityBytes": count(either(&data["user_capacity"]["bytes"], &data["nvme_total_capacity"])),
        "health": health, "reasons": reasons, "sampledAt": at, "temperature": temperature,
        "powerOnHours": count(either(&data["power_on_time"]["hours"], &nvme["power_on_hours"])),
        "percentageUsed": used, "availableSpare": spare, "spareThreshold": threshold,
        "reallocatedSectors": reallocated, "pendingSectors": pending, "uncorrectableSectors": uncorrectable,
        "mediaErrors": media, "errorCount": count(logged), "unsafeShutdowns": count(&nvme["unsafe_shutdowns"]),
        "bytesRead": blocks(&nvme["data_units_read"]), "bytesWritten": blocks(&nvme["data_units_written"]),
        "selfTest": {
            "supported": supported, "running": running, "remainingPercent": remaining.filter(|_| running),
            "shortMinutes": count(&polling["short"]), "extendedMinutes": count(&polling["extended"]),
        },
        "tests": tests, "errors": errors, "attributes": attributes, "history": [],
    })
}

/// SD cards and eMMC say this much without any tool.
fn card(path: &Path, at: &str) -> Option<Value> {
    let field = |file: &str| sample::small(&path.join(file)).unwrap_or_default();
    let kind = field("device/type");
    let (protocol, fallback) = match kind.as_str() {
        "SD" => ("SD", "SD card"),
        "MMC" => ("eMMC", "eMMC"),
        _ => return None,
    };
    let name = Some(field("device/name")).filter(|name| !name.is_empty());
    let device = format!("/dev/{}", path.file_name()?.to_str()?);
    let known = json!({ "model_name": name.as_deref().unwrap_or(fallback), "serial_number": field("device/cid") });
    let mut row = describe(&known, &device, at);
    row["protocol"] = protocol.into();
    let bytes = sample::digits(&field("size")).and_then(|sectors| sectors.checked_mul(512));
    row["capacityBytes"] = json!(bytes.filter(|bytes| (1..=SAFE).contains(bytes)));
    if protocol == "SD" {
        let note = "This SD card does not expose a standard health reading. Keep a current backup.";
        row["reasons"] = json!([note]);
        return Some(row);
    }
    let (mut health, note) = match field("device/pre_eol_info").to_lowercase().as_str() {
        "0x01" => ("passed", "Reserved blocks are within the normal range."),
        "0x02" => ("warning", "Reserved blocks are running low. Back up the device."),
        "0x03" => (
            "failed",
            "Reserved blocks are critically low. Back up and replace this device.",
        ),
        _ => (
            "unavailable",
            "This eMMC device did not report its reserved block status.",
        ),
    };
    let mut reasons = vec![note.to_owned()];
    // Two kinds of memory each report a range. The most worn one counts, and unknown is not zero.
    let life = field("device/life_time");
    let wear = life
        .split_whitespace()
        .filter_map(|part| u8::from_str_radix(part.strip_prefix("0x0")?, 16).ok())
        .filter(|wear| (1..=11).contains(wear))
        .max();
    if let Some(wear) = wear {
        reasons.push(if wear < 11 {
            format!("Estimated endurance used: {}–{}%.", (wear - 1) * 10, wear * 10)
        } else {
            "The rated endurance has been exceeded.".to_owned()
        });
        if wear >= 10 && health != "failed" {
            health = "warning";
        }
    }
    row["health"] = health.into();
    row["reasons"] = reasons.into();
    Some(row)
}

/// Everything but the logs is new. A drive that sleeps said nothing that could be added to.
fn merged(mut quick: Value, logs: Option<&Value>) -> Value {
    let same = |logs: &&Value| logs["serial_number"] == quick["serial_number"] && given(&quick["smart_status"]);
    let Some(Value::Object(logs)) = logs.filter(same) else {
        return quick;
    };
    // These two bits speak of the logs, which a quick look does not read.
    let code = |value: &Value| value["exit_status"].as_i64().unwrap_or(0);
    let status = code(&quick["smartctl"]) | (code(&logs["smartctl"]) & 192);
    if let Value::Object(quick) = &mut quick {
        for (key, value) in logs {
            if !quick.contains_key(key) && key != "power_mode" {
                quick.insert(key.clone(), value.clone());
            }
        }
    }
    quick["smartctl"]["exit_status"] = status.into();
    quick
}

/// A disk that no tool can ask still has a name and a size.
fn plain_disk(path: &Path, at: &str) -> Option<Value> {
    let name = path.file_name()?.to_str()?;
    let field = |file: &str| sample::small(&path.join(file)).unwrap_or_default();
    let bytes = sample::digits(&field("size"))?
        .checked_mul(512)
        .filter(|bytes| (1..=SAFE).contains(bytes))?;
    let made_up = name.starts_with("vd") || name.starts_with("xvd");
    let known = [
        field("device/model"),
        if made_up {
            "Virtual disk".to_owned()
        } else {
            String::new()
        },
    ];
    let device = format!("/dev/{name}");
    let model = known
        .into_iter()
        .find(|model| !model.is_empty())
        .unwrap_or_else(|| device.clone());
    let mut row = describe(&json!({ "model_name": model }), &device, at);
    row["capacityBytes"] = bytes.into();
    row["protocol"] = if made_up {
        "Virtual"
    } else if name.starts_with("nvme") {
        "NVMe"
    } else {
        "Disk"
    }
    .into();
    Some(row)
}

fn known_device(name: &str) -> bool {
    let letters = |text: &str, most: usize| {
        (1..=most).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_lowercase())
    };
    let number = |text: &str| text.len() <= 4 && sample::digits(text).is_some();
    let Some(name) = name.strip_prefix("/dev/") else {
        return false;
    };
    let nvme = |rest: &str| match rest.split_once('n') {
        Some((controller, space)) => number(controller) && number(space),
        None => number(rest),
    };
    // Drives behind a RAID controller are reached through its bus.
    name.strip_prefix("bus/").is_some_and(number)
        || name.strip_prefix("sd").is_some_and(|rest| letters(rest, 3))
        || name.strip_prefix("hd").is_some_and(|rest| letters(rest, 1))
        || name.strip_prefix("nvme").is_some_and(nvme)
}

fn known_driver(name: &str) -> bool {
    let (kind, option) = name
        .split_once(',')
        .map_or((name, None), |(kind, option)| (kind, Some(option)));
    let number = |most: usize| option.is_none_or(|option| option.len() <= most && sample::digits(option).is_some());
    match kind {
        "ata" | "scsi" | "sntasmedia" | "sntjmicron" | "sntrealtek" => option.is_none(),
        "sat" => number(2),
        "megaraid" | "sat+megaraid" => option.is_some() && number(3),
        "nvme" => number(4),
        _ => false,
    }
}

fn tool() -> Option<&'static str> {
    TOOLS.into_iter().find(|path| {
        std::fs::metadata(path)
            .is_ok_and(|info| info.is_file() && info.uid() == 0 && info.mode() & 0o022 == 0 && info.mode() & 0o111 != 0)
    })
}

/// Before 7.3 smartctl refuses the second number and with it the whole call. It also tells the tests of a SAS drive
/// only in its text.
fn older(arguments: &[&str], answer: &Value) -> Option<Vec<String>> {
    let refused = answer["smartctl"]["exit_status"] == 1
        && answer["smartctl"]["messages"].each().any(|message| {
            message["string"]
                .as_str()
                .is_some_and(|text| text.contains("INVALID ARGUMENT TO -n"))
        });
    let mut simple: Vec<String> = arguments.iter().map(|&argument| argument.to_owned()).collect();
    let at = simple
        .iter()
        .position(|argument| argument == AWAKE[2])
        .filter(|_| refused)?;
    simple[at] = "standby,3".into();
    simple.push("--json=o".into());
    Some(simple)
}

fn told_in_text(data: &mut Value) {
    let lines = data["smartctl"]["output"].take();
    let rows: Vec<Value> = lines.texts().filter_map(scsi_test).take(20).collect();
    if data["device"]["protocol"] == "SCSI" && data["scsi_self_test_0"].is_null() {
        for (at, row) in rows.into_iter().enumerate() {
            data[format!("scsi_self_test_{at}")] = row;
        }
    }
}

/// `# 1  Background short  Failed in segment -->       -    1234                 - [-   -    -]`
fn scsi_test(line: &str) -> Option<Value> {
    const RESULTS: [(&str, u8); 9] = [
        ("Completed", 0),
        ("Aborted (by user command)", 1),
        ("Aborted (device reset ?)", 2),
        ("Unknown error, incomplete", 3),
        ("Completed, segment failed", 4),
        ("Failed in first segment", 5),
        ("Failed in second segment", 6),
        ("Failed in segment", 7),
        ("Self test in progress", 15),
    ];
    let row = line.strip_prefix('#')?.trim_start().split_once("  ")?.1;
    let (kind, rest) = (row.get(..16)?.trim(), row.get(16..)?.trim_start());
    let (text, value) = RESULTS
        .into_iter()
        .filter(|(text, _)| rest.starts_with(text))
        .max_by_key(|(text, _)| text.len())?;
    let hours = rest[text.len()..]
        .split('[')
        .next()?
        .split_whitespace()
        .rev()
        .nth(1)
        .and_then(|hours| hours.parse::<u32>().ok());
    Some(json!({
        "code": { "string": kind }, "result": { "value": value, "string": text }, "power_on_time": { "hours": hours },
    }))
}

fn smartctl(arguments: &[&str]) -> io::Result<Value> {
    let program = tool().ok_or(io::ErrorKind::NotFound)?;
    let device = arguments.last().filter(|last| last.starts_with("/dev/"));
    let controller = |device: &str| {
        device.starts_with("/dev/bus/") && arguments.iter().any(|argument| argument.contains("megaraid,"))
    };
    if device.is_some_and(|device| !controller(device) && !is_disk(Path::new(device))) {
        return Err(io::ErrorKind::NotFound.into());
    }
    // The exit status only repeats what the answer says.
    let ask = |arguments: &[&str]| -> io::Result<Value> {
        let answer = crate::command::output(program, arguments, ANSWER, Duration::from_secs(10))?;
        Ok(serde_json::from_slice(&answer.text)?)
    };
    let mut value = ask(arguments)?;
    if let Some(simple) = older(arguments, &value) {
        value = ask(&simple.iter().map(String::as_str).collect::<Vec<_>>())?;
    }
    told_in_text(&mut value);
    if value["device"]["protocol"] == "NVMe"
        && arguments.iter().any(|argument| matches!(*argument, "-x" | "-c"))
        && let Some(device) = device
    {
        nvme::complete(&mut value, device);
    }
    value
        .is_object()
        .then_some(value)
        .ok_or(io::ErrorKind::InvalidData.into())
}

impl Drives {
    pub fn new(state: &Path) -> Arc<Self> {
        Self::with(state, "/sys/block".into(), Box::new(smartctl))
    }

    fn with(state: &Path, blocks: PathBuf, command: Tool) -> Arc<Self> {
        Arc::new(Self {
            history: state.join("drive-health-history.json"),
            saved: state.join("drive-health.json"),
            blocks,
            command,
            state: Mutex::default(),
            sample: Arc::default(),
            deep: Arc::default(),
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        crate::files::locked(&self.state)
    }

    fn cards(&self) -> Vec<PathBuf> {
        let whole = |path: &PathBuf| {
            let name = path.file_name().and_then(|name| name.to_str());
            // Never the boot areas or partitions of a card.
            name.and_then(|name| name.strip_prefix("mmcblk"))
                .and_then(sample::digits)
                .is_some()
        };
        let entries = crate::files::items(&self.blocks);
        let mut cards: Vec<PathBuf> = entries.map(|entry| entry.path()).filter(whole).collect();
        cards.sort_unstable();
        cards.truncate(SHOWN);
        cards
    }

    /// Whole disks that the scan did not name.
    fn others(&self, scanned: &[(String, String)]) -> Vec<PathBuf> {
        let nvme = scanned.iter().any(|(device, _)| device.starts_with("/dev/nvme"));
        let missed = |path: &PathBuf| {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                return false;
            };
            let device = format!("/dev/{name}");
            let made_up = ["vd", "xvd"].iter().any(|kind| {
                name.strip_prefix(kind)
                    .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_lowercase()))
            });
            (known_device(&device) || made_up)
                && !(nvme && name.starts_with("nvme"))
                && !scanned.iter().any(|(known, _)| *known == device)
        };
        let entries = crate::files::items(&self.blocks);
        let mut others: Vec<PathBuf> = entries.map(|entry| entry.path()).filter(missed).collect();
        others.sort_unstable();
        others
    }

    /// Which USB adapter a disk hangs on, by the number of its maker.
    fn adapter(&self, device: &str) -> Option<&'static str> {
        let name = device.strip_prefix("/dev/")?;
        let place = self.blocks.join(name).join("device").canonicalize().ok()?;
        let maker = place
            .ancestors()
            .find_map(|place| sample::small(&place.join("idVendor")))?;
        match maker.as_str() {
            "174c" => Some("sntasmedia"),
            "152d" => Some("sntjmicron"),
            "0bda" => Some("sntrealtek"),
            _ => None,
        }
    }

    fn scan(&self) -> io::Result<(Vec<(String, String)>, bool)> {
        let data = (self.command)(&["--scan", "-j"])?;
        let devices = data["devices"].as_array().ok_or(io::ErrorKind::InvalidData)?;
        let mut found: Vec<(String, String)> = devices
            .iter()
            .take(128)
            .filter_map(|row| Some((row["name"].as_str()?.to_owned(), row["type"].as_str()?.to_owned())))
            .filter(|(device, driver)| known_device(device) && known_driver(driver))
            .collect();
        let limited = devices.len() > found.len();
        found.sort_unstable();
        found.dedup();
        Ok((found, limited))
    }

    fn probe(&self, device: &str, driver: &str, before: Option<&str>) -> io::Result<(Value, String)> {
        let read = |driver: &str| {
            // An NVMe drive says everything at once.
            let what: &[&str] = if driver == "nvme" || driver.starts_with("snt") {
                &["-x"]
            } else {
                &QUICK
            };
            (self.command)(&[&AWAKE[..], what, &["-d", driver, device]].concat())
        };
        let code = |data: &Value| data["smartctl"]["exit_status"].as_i64();
        let answers = |data: &Value| {
            code(data).unwrap_or(0) & 3 == 0
                && data["smart_status"]["passed"].is_boolean()
                && matches!(data["device"]["protocol"].as_str(), Some("ATA" | "NVMe"))
        };
        if let Some(before) = before.filter(|before| *before != driver)
            && let Ok(data) = read(before)
            && (answers(&data) || code(&data) == Some(3))
        {
            return Ok((data, before.to_owned()));
        }
        let data = read(driver)?;
        let vendor = plain(told(&data["scsi_vendor"], &data["vendor"])).to_lowercase();
        let virtual_disk = ["qemu", "vmware", "virtio"].iter().any(|name| vendor.starts_with(name));
        let silent = !given(&data["smart_status"]) && !given(&data["power_mode"]) && !virtual_disk;
        if driver == "scsi" && matches!(code(&data), Some(0 | 4)) && silent {
            // Many USB adapters call themselves plain SCSI. The better answer is used only if there is one.
            for other in ["sat"].into_iter().chain(self.adapter(device)) {
                if let Ok(better) = read(other)
                    && answers(&better)
                {
                    return Ok((better, other.to_owned()));
                }
            }
        }
        Ok((data, driver.to_owned()))
    }

    fn look(&self, device: &str, driver: &str, at: &str, before: &[Value]) -> Looked {
        let (worked, logs) = {
            let state = self.state();
            let worked = state
                .targets
                .values()
                .find(|target| target.0 == device && target.1 == driver);
            (
                worked.map(|target| target.2.clone()),
                state.logs.get(device).map(|(_, logs)| logs.clone()),
            )
        };
        let Ok((data, working)) = self.probe(device, driver, worked.as_deref()) else {
            let mut row = describe(&json!({}), device, at);
            row["reasons"] = json!(["The drive did not answer."]);
            return (row, None);
        };
        let data = merged(data, logs.as_ref());
        let mut row = describe(&data, device, at);
        let known = before.iter().find(|row| row["device"] == device);
        if let Some(known) = known.filter(|_| !identity(&data, device).1)
            && matches!(row["health"].as_str(), Some("sleeping" | "unavailable"))
        {
            // A sleeping drive does not say who it is.
            for key in ["id", "model", "firmware", "capacityBytes", "protocol"] {
                row[key] = known[key].clone();
            }
            row["selfTest"]["supported"] = known["selfTest"]["supported"].clone();
        }
        (row, Some((device.to_owned(), driver.to_owned(), working)))
    }

    fn collect(&self) -> io::Result<Value> {
        let at = sample::iso(SystemTime::now());
        let mut found: Vec<Value> = self.cards().iter().filter_map(|path| card(path, &at)).collect();
        let (devices, limited, failure) = match self.scan() {
            Err(error) => (Vec::new(), true, Some(error)),
            Ok((devices, limited)) => (devices, limited, None),
        };
        found.extend(self.others(&devices).iter().filter_map(|path| plain_disk(path, &at)));
        found.truncate(SHOWN);
        if let Some(error) = failure.filter(|_| found.is_empty()) {
            return Err(error);
        }
        let room = SHOWN.saturating_sub(found.len());
        let limited = limited || devices.len() > room;
        let before = self.state().last.clone();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let looked: Vec<Mutex<Option<Looked>>> = devices.iter().take(room).map(|_| Mutex::default()).collect();
        std::thread::scope(|scope| {
            for _ in 0..looked.len().min(8) {
                scope.spawn(|| {
                    while let at_index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                        && let Some(slot) = looked.get(at_index)
                    {
                        let (device, driver) = &devices[at_index];
                        *slot.lock().unwrap() = Some(self.look(device, driver, &at, &before));
                    }
                });
            }
        });
        let mut targets: HashMap<String, Target> = HashMap::new();
        for (row, target) in looked.into_iter().filter_map(|slot| slot.into_inner().ok().flatten()) {
            let id = row["id"].text().to_owned();
            // One controller can appear several times.
            if targets.contains_key(&id) {
                continue;
            }
            targets.extend(target.map(|target| (id, target)));
            found.push(row);
        }
        let kept = self.remember(&mut found).is_ok();
        let awake = |target: &&Target| {
            let row = found.iter().find(|row| row["device"] == target.0.as_str());
            row.is_some_and(|row| !matches!(row["health"].as_str(), Some("sleeping" | "unavailable")))
        };
        let mut state = self.state();
        let read = |target: &&Target| state.logs.get(&target.0).is_some_and(|(at, _)| at.elapsed() < LOGS);
        let quick = |target: &&Target| target.2 != "nvme" && !target.2.starts_with("snt");
        let wanted = targets
            .values()
            .filter(quick)
            .filter(awake)
            .filter(|target| !read(target));
        state.wanted = wanted.cloned().collect();
        let complete = state.wanted.is_empty();
        state.targets = targets;
        state.last.clone_from(&found);
        drop(state);
        let value = json!({
            "available": true, "sampledAt": at, "limited": limited, "historyAvailable": kept,
            "complete": complete, "drives": found,
        });
        let _ = crate::files::save(&self.saved, &value);
        Ok(value)
    }

    /// Reads the long logs one drive after the other, while its health is already shown.
    fn study(&self, wanted: &[Target]) -> Value {
        for (device, _, driver) in wanted {
            let logs = (self.command)(&[&AWAKE[..], &["-x", "-d", driver, device]].concat());
            let logs = logs.unwrap_or_default();
            self.state().logs.insert(device.clone(), (Instant::now(), logs));
        }
        self.sample.expire();
        Value::Null
    }

    /// The reading from before Orbis was started.
    fn earlier(&self) -> Option<Value> {
        let value: Value = crate::files::load(&self.saved, 2 * ANSWER as u64)?;
        let fits = value["available"] == true && value["drives"].as_array().is_some_and(|drives| !drives.is_empty());
        fits.then(|| sample::with(&value, json!({ "stale": true, "complete": false })))
    }

    /// One point an hour for a week. The worst reading of the hour stays.
    fn remember(&self, found: &mut [Value]) -> io::Result<()> {
        let saved = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.history);
        let mut saved: Map<String, Value> = match saved {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Map::new(),
            saved => {
                let saved = saved?;
                let info = saved.metadata()?;
                if !info.is_file() || info.len() > 2 * ANSWER as u64 {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                serde_json::from_reader(io::BufReader::new(saved))?
            }
        };
        let oldest = sample::iso(SystemTime::now() - WEEK);
        let since = |point: &Value| point["at"].as_str().is_some_and(|at| at >= oldest.as_str());
        let mut all: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for (id, points) in &mut saved {
            let points: Vec<Value> = points.as_array_mut().map(std::mem::take).unwrap_or_default();
            if id.starts_with("drive:") && points.last().is_some_and(since) {
                all.insert(id.clone(), points.into_iter().filter(since).collect());
            }
        }
        for row in found {
            let points = all.entry(row["id"].text().to_owned()).or_default();
            let mut point = json!({ "at": row["sampledAt"] });
            let measured = ["temperature", "percentageUsed", "pendingSectors", "mediaErrors"];
            for key in measured.iter().chain(&["health"]) {
                point[*key] = row[*key].clone();
            }
            let hour = |point: &Value| point["at"].as_str().and_then(|at| at.get(..13)).map(str::to_owned);
            if let Some(old) = points.pop_if(|last| hour(last) == hour(&point)) {
                let severity = |point: &Value| {
                    ["sleeping", "passed", "unavailable", "warning", "failed"]
                        .iter()
                        .position(|health| point["health"] == *health)
                };
                if severity(&old) > severity(&point) {
                    point["health"] = old["health"].clone();
                }
                for key in measured {
                    if old[key].as_f64() > point[key].as_f64() {
                        point[key] = old[key].clone();
                    }
                }
            }
            points.push(point);
            let extra = points.len().saturating_sub(168);
            points.drain(..extra);
            row["history"] = points.clone().into();
        }
        let mut kept: Vec<(String, Vec<Value>)> = all.into_iter().collect();
        kept.sort_by_cached_key(|(_, points)| {
            std::cmp::Reverse(points.last().map(|point| point["at"].text().to_owned()))
        });
        kept.truncate(64);
        let kept: Map<String, Value> = kept.into_iter().map(|(id, points)| (id, points.into())).collect();
        crate::files::save(&self.history, &kept)
    }

    pub fn read(self: &Arc<Self>) -> Value {
        let missing = tool().is_none();
        if missing && self.cards().is_empty() && self.others(&[]).is_empty() {
            self.sample.expire();
            let reason = "This server reports no drives.";
            return json!({ "available": false, "reason": reason });
        }
        let mut state = self.state();
        // Without the tool the last reading said nothing about these drives.
        if std::mem::replace(&mut state.missing, missing) && !missing {
            self.sample.expire();
        }
        let testing = state.last.iter().any(|row| row["selfTest"]["running"] == true);
        let busy = state.busy;
        drop(state);
        if !busy {
            let own = Arc::clone(self);
            let every = Duration::from_secs(if testing { 10 } else { 60 });
            self.sample.renew(every, move || own.collect());
        }
        let latest = match self.sample.latest(Duration::from_millis(1500)) {
            Latest::Collecting => self
                .earlier()
                .unwrap_or_else(|| json!({ "available": false, "reason": "Collecting drive health readings." })),
            latest => latest.show("Drive", 180),
        };
        let wanted = std::mem::take(&mut self.state().wanted);
        if !wanted.is_empty() {
            let own = Arc::clone(self);
            self.deep.renew(Duration::ZERO, move || Ok(own.study(&wanted)));
        }
        let real = |name: &str| ["sd", "hd", "nvme"].iter().any(|kind| name.starts_with(kind));
        let real = |path: &PathBuf| path.file_name().and_then(|name| name.to_str()).is_some_and(real);
        if missing && self.others(&[]).iter().any(real) {
            return sample::with(&latest, json!({ "toolsMissing": true }));
        }
        latest
    }

    pub fn test(&self, id: &str, kind: &str) -> io::Result<Value> {
        let option: &[&str] = match kind {
            "short" => &["-t", "short"],
            "extended" => &["-t", "long"],
            "abort" => &["-X"],
            _ => return Err(refuse("Choose a drive and a supported self-test.")),
        };
        let mut state = self.state();
        if state.busy || state.tested.is_some_and(|at| at.elapsed() < Duration::from_secs(5)) {
            return Err(refuse("A drive operation is in progress. Wait and try again."));
        }
        let target = state.targets.get(id).cloned();
        let target = target.ok_or_else(|| refuse("Refresh drive health before starting a self-test."))?;
        state.busy = true;
        drop(state);
        let result = self.start(id, option, &target);
        let mut state = self.state();
        state.busy = false;
        if result.is_ok() {
            state.tested = Some(Instant::now());
            self.sample.expire();
        }
        result.map(|()| {
            let message = if kind == "abort" {
                "Self-test stop requested."
            } else {
                "Self-test started. The drive will record its result."
            };
            json!({ "accepted": true, "message": message })
        })
    }

    fn start(&self, id: &str, option: &[&str], (device, scanned, driver): &Target) -> io::Result<()> {
        let connected = self.scan()?.0.contains(&(device.clone(), scanned.clone()));
        if !connected {
            return Err(refuse("The selected drive is no longer connected."));
        }
        let about = (self.command)(&["--json=o", "-i", "-H", "-c", "-l", "selftest", "-d", driver, device])?;
        let now = describe(&about, device, "");
        let running = now["selfTest"]["running"] == true;
        if now["id"] != id || now["selfTest"]["supported"] != true || now["health"] == "unavailable" {
            return Err(refuse(
                "The drive changed or does not support self-tests. Refresh its readings.",
            ));
        }
        match (option[0], running) {
            ("-X", false) => return Err(refuse("This drive has no running self-test to stop.")),
            ("-t", true) => return Err(refuse("A self-test is already running on this drive.")),
            _ => {}
        }
        if driver == "nvme" && device.starts_with("/dev/nvme") && old(&about) {
            return nvme::test(device, option.get(1).copied().unwrap_or("stop"))
                .map_err(|_| refuse("The drive did not accept the self-test request."));
        }
        let answer = (self.command)(&[&["-j"], option, &["-d", driver, device]].concat())?;
        match answer["smartctl"]["exit_status"].as_i64() {
            Some(code) if code & 7 == 0 => Ok(()),
            _ => Err(refuse("The drive did not accept the self-test request.")),
        }
    }
}

/// smartctl is only ever pointed at a real disk.
fn is_disk(path: &Path) -> bool {
    let kind = std::fs::symlink_metadata(path).map(|info| info.file_type());
    // An NVMe drive is asked through its controller, which is not a block device.
    let controller = || {
        let name = path.file_name().and_then(|name| name.to_str());
        name.and_then(|name| name.strip_prefix("nvme"))
            .and_then(sample::digits)
            .is_some()
    };
    kind.is_ok_and(|kind| kind.is_block_device() || (kind.is_char_device() && controller()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nvme(serial: &str) -> Value {
        json!({
            "model_name": "Test NVMe", "serial_number": serial, "device": { "protocol": "NVMe" },
            "smartctl": { "exit_status": 0 }, "smart_status": { "passed": true }, "temperature": { "current": 42 },
            "nvme_optional_admin_commands": { "self_test": true },
            "nvme_smart_health_information_log": { "percentage_used": 8, "data_units_written": 10 },
        })
    }

    fn place(name: &str) -> crate::fake::Folder {
        let path = crate::fake::Folder::new(name);
        std::fs::create_dir(path.join("block")).unwrap();
        path
    }

    #[test]
    fn names_only_whole_disks() {
        let yes = [
            "/dev/sda",
            "/dev/sdaaa",
            "/dev/hdb",
            "/dev/nvme0",
            "/dev/nvme10n1",
            "/dev/bus/0",
        ];
        assert!(yes.iter().all(|name| known_device(name)));
        let no = [
            "/dev/sda1",
            "/dev/sdaaaa",
            "/dev/nvme0n1p1",
            "/dev/nvme",
            "/tmp/sda",
            "--help",
            "/dev/../sda",
            "/dev/bus/0/1",
        ];
        assert!(!no.iter().any(|name| known_device(name)));
        assert!(["sat,12", "nvme,0xffff", "sat"].map(known_driver) == [true, false, true]);
        assert!(!known_driver("sat; rm -rf /"));
        assert!(["megaraid,8", "sat+megaraid,12", "megaraid"].map(known_driver) == [true, true, false]);
    }

    #[test]
    fn keeps_the_identity_of_earlier_versions() {
        let (id, stable) = identity(
            &json!({ "model_name": "Modèl \"é\"", "wwn": { "oui": 2, "naa": 5 } }),
            "/dev/sda",
        );
        assert_eq!((id.as_str(), stable), ("drive:bac313db224ae9177e54c87e", true));
        assert_eq!(
            identity(&json!({}), "/dev/sda"),
            ("drive:4fd881c30700601f2faded89".to_owned(), false)
        );
    }

    #[test]
    fn one_broken_drive_hides_no_other_and_history_keeps_the_worst() {
        let root = place("collect");
        let warm = Arc::new(std::sync::atomic::AtomicI64::new(70));
        let heat = Arc::clone(&warm);
        let drives = Drives::with(
            &root,
            root.join("block"),
            Box::new(move |arguments| {
                if arguments[0] == "--scan" {
                    let devices: Vec<Value> = (0..6)
                        .map(|at| json!({ "name": format!("/dev/nvme{at}"), "type": "nvme" }))
                        .collect();
                    return Ok(json!({ "devices": devices }));
                }
                let device = arguments.last().unwrap();
                assert_eq!(arguments[1..3], ["-n", "standby,3,5"]);
                if *device == "/dev/nvme0" {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                let mut data = nvme(device);
                data["temperature"]["current"] = heat.load(std::sync::atomic::Ordering::Relaxed).into();
                Ok(data)
            }),
        );
        let value = drives.collect().unwrap();
        assert_eq!(value["drives"].as_array().unwrap().len(), 6);
        assert_eq!(drives.state().targets.len(), 5);
        assert!(!std::fs::read_to_string(&drives.history).unwrap().contains("/dev/"));
        warm.store(30, std::sync::atomic::Ordering::Relaxed);
        let value = drives.collect().unwrap();
        let row = &value["drives"][1];
        let peak = row["history"]
            .as_array()
            .unwrap()
            .iter()
            .map(|point| point["temperature"].as_i64())
            .max();
        assert_eq!((&row["temperature"], peak), (&json!(30), Some(Some(70))));
        assert_eq!(value["historyAvailable"], true);
    }

    #[test]
    fn tests_only_the_drive_that_was_shown() {
        let root = place("test");
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (log, serial) = (Arc::clone(&asked), Arc::new(Mutex::new("A".to_owned())));
        let current = Arc::clone(&serial);
        let drives = Drives::with(
            &root,
            root.join("block"),
            Box::new(move |arguments| {
                log.lock().unwrap().push(arguments.join(" "));
                Ok(match arguments {
                    ["--scan", ..] => json!({ "devices": [{ "name": "/dev/nvme0", "type": "nvme" }] }),
                    ["-j", "-t", ..] => json!({ "smartctl": { "exit_status": 0 } }),
                    _ => nvme(&current.lock().unwrap()),
                })
            }),
        );
        let id = drives.collect().unwrap()["drives"][0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(drives.test(&id, "erase").is_err());
        *serial.lock().unwrap() = "B".to_owned();
        assert!(drives.test(&id, "short").unwrap_err().to_string().contains("changed"));
        *serial.lock().unwrap() = "A".to_owned();
        assert_eq!(drives.test(&id, "extended").unwrap()["accepted"], true);
        assert_eq!(asked.lock().unwrap().last().unwrap(), "-j -t long -d nvme /dev/nvme0");
        assert!(
            drives
                .test(&id, "short")
                .unwrap_err()
                .to_string()
                .contains("in progress")
        );
    }

    #[test]
    fn asks_an_older_smartctl_in_its_own_words() {
        let refusal = |text: &str| json!({ "smartctl": { "exit_status": 1, "messages": [{ "string": text }] } });
        let asked = ["-j", "-n", "standby,3,5", "-i", "/dev/sda"];
        let old = refusal("=======> INVALID ARGUMENT TO -n: standby,3,5");
        assert_eq!(
            older(&asked, &old).unwrap(),
            ["-j", "-n", "standby,3", "-i", "/dev/sda", "--json=o"]
        );
        assert!(older(&["-j", "--scan"], &old).is_none());
        assert!(older(&asked, &refusal("/dev/sda: Unable to detect device type")).is_none());
        assert!(older(&asked, &json!({ "smartctl": { "exit_status": 0 } })).is_none());

        let mut sas = json!({ "device": { "protocol": "SCSI" }, "smartctl": { "output": [
            "Num  Test              Status                 segment  LifeTime  LBA_first_err [SK ASC ASQ]",
            "# 1  Background long   Self test in progress ...   -     NOW                 - [-   -    -]",
            "# 2  Background short  Failed in segment -->       3    1234            0x1f00 [0x3 0x11 0x0]",
            "#10  Background short  Completed                   -     812                 - [-   -    -]",
        ] } });
        told_in_text(&mut sas);
        assert_eq!(sas["scsi_self_test_0"]["result"]["value"], 15);
        assert_eq!(
            sas["scsi_self_test_1"],
            json!({
                "code": { "string": "Background short" }, "result": { "value": 7, "string": "Failed in segment" },
                "power_on_time": { "hours": 1234 },
            })
        );
        assert_eq!(sas["scsi_self_test_2"]["power_on_time"]["hours"], 812);
        assert!(sas["smartctl"]["output"].is_null());
    }

    #[test]
    fn offers_a_test_to_every_drive_that_can_do_one() {
        let supported = |data: &Value, device: &str| describe(data, device, "")["selfTest"]["supported"] == true;
        let mut drive = nvme("A");
        drive["smartctl"]["version"] = json!([7, 2]);
        assert!(supported(&drive, "/dev/nvme0"));
        assert!(!supported(&drive, "/dev/sda"), "an adapter needs a newer smartctl");
        drive["nvme_optional_admin_commands"]["self_test"] = false.into();
        assert!(!supported(&drive, "/dev/nvme0"));
        drive["nvme_optional_admin_commands"] = Value::Null;
        drive["smartctl"]["version"] = json!([7, 4]);
        assert!(!supported(&drive, "/dev/sda"));
        drive["nvme_self_test_log"] = json!({ "current_self_test_operation": { "value": 0 } });
        assert!(supported(&drive, "/dev/sda"));

        let mut sas = json!({
            "scsi_model_name": "ST4000NM", "serial_number": "B", "device": { "protocol": "SCSI" },
            "smartctl": { "exit_status": 4 }, "smart_status": { "passed": true },
        });
        assert!(!supported(&sas, "/dev/sda"));
        sas["smartctl"]["exit_status"] = 0.into();
        assert!(supported(&sas, "/dev/sda"), "it never tested itself");
        sas["smartctl"]["exit_status"] = 4.into();
        sas["scsi_extended_self_test_seconds"] = 26_000.into();
        assert!(supported(&sas, "/dev/sda"));
        sas["scsi_self_test_0"] = json!({ "code": { "string": "Background short" }, "result": { "value": 15 } });
        sas["scsi_self_test_1"] = json!({
            "code": { "string": "Background long" }, "result": { "value": 0, "string": "Completed" },
            "power_on_time": { "hours": 812 },
        });
        let row = describe(&sas, "/dev/sda", "");
        assert_eq!(row["selfTest"]["running"], true);
        assert_eq!(
            row["tests"],
            json!([{ "type": "Background long", "status": "Completed", "passed": true, "hours": 812 }])
        );
        assert_eq!(row["model"], "ST4000NM");
        sas["smartctl"]["exit_status"] = 0.into();
        sas["scsi_self_test_0"]["result"] = json!({ "value": 7, "string": "Failed in segment" });
        let row = describe(&sas, "/dev/sda", "");
        assert_eq!(row["health"], "warning");
        assert_eq!(row["reasons"], json!(["The last completed self-test failed."]));
    }

    #[test]
    fn reads_cards_without_a_tool() {
        let root = place("cards");
        let write = |file: &str, text: &str| {
            let path = root.join("block/mmcblk0").join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        std::fs::create_dir_all(root.join("block/mmcblk0boot0")).unwrap();
        write("size", "4096");
        write("device/type", "MMC");
        write("device/pre_eol_info", "0x01");
        write("device/life_time", "0x00 0x0a");
        write("device/cid", "PRIVATE");
        let drives = Drives::with(
            &root,
            root.join("block"),
            Box::new(|_| Err(io::ErrorKind::NotFound.into())),
        );
        let value = drives.collect().unwrap();
        let row = &value["drives"][0];
        assert_eq!(
            (&row["health"], &row["capacityBytes"]),
            (&json!("warning"), &json!(4096 * 512))
        );
        assert!(row["reasons"][1].as_str().unwrap().contains("90–100%"));
        assert!(!value.to_string().contains("PRIVATE"));
    }

    #[test]
    fn asks_an_nvme_drive_through_its_controller() {
        for disk in crate::files::items("/sys/class/nvme") {
            assert!(is_disk(&Path::new("/dev").join(disk.file_name())));
        }
        for other in ["/dev/null", "/dev/tty", "/dev/nvme-fabrics", "/etc/passwd"] {
            assert!(!is_disk(Path::new(other)), "{other}");
        }
    }

    fn disk(serial: &str) -> Value {
        json!({
            "model_name": "Test disk", "serial_number": serial, "device": { "protocol": "ATA" },
            "smartctl": { "exit_status": 0 }, "smart_status": { "passed": true }, "temperature": { "current": 30 },
        })
    }

    #[test]
    fn the_health_comes_first_and_the_long_logs_follow() {
        let root = place("logs");
        let drives = Drives::with(
            &root,
            root.join("block"),
            Box::new(|arguments| {
                if arguments[0] == "--scan" {
                    return Ok(json!({ "devices": [{ "name": "/dev/sda", "type": "scsi" }] }));
                }
                let mut data = disk("A");
                match (arguments.contains(&"-x"), arguments.contains(&"sat")) {
                    (_, false) => return Ok(json!({ "smartctl": { "exit_status": 4 } })),
                    (true, _) => {
                        data["smartctl"]["exit_status"] = 64.into();
                        data["temperature"]["current"] = 99.into();
                        let entry = json!({ "error_description": "Old error", "lifetime_hours": 7 });
                        data["ata_smart_error_log"] = json!({ "extended": { "count": 1, "table": [entry] } });
                    }
                    _ => {}
                }
                Ok(data)
            }),
        );
        let first = drives.collect().unwrap();
        assert_eq!(
            (&first["complete"], &first["drives"][0]["health"]),
            (&json!(false), &json!("passed"))
        );
        let wanted = drives.state().wanted.clone();
        assert_eq!(wanted[0].2, "sat");
        drives.study(&wanted);
        let second = drives.collect().unwrap();
        let row = &second["drives"][0];
        assert_eq!((&second["complete"], &row["errorCount"]), (&json!(true), &json!(1)));
        assert_eq!((&row["temperature"], &row["health"]), (&json!(30), &json!("warning")));
        let fresh = Drives::with(
            &root,
            root.join("block"),
            Box::new(|_| Err(io::ErrorKind::TimedOut.into())),
        );
        let earlier = fresh.earlier().unwrap();
        assert_eq!(
            (&earlier["stale"], &earlier["drives"][0]["model"]),
            (&json!(true), &json!("Test disk"))
        );
    }

    #[test]
    fn names_disks_that_nobody_can_ask() {
        let root = place("others");
        for (name, size, model) in [
            ("vda", "2048", ""),
            ("sda", "4096", "Old disk"),
            ("sdb", "0", "Reader"),
            ("dm-0", "9", ""),
        ] {
            std::fs::create_dir_all(root.join("block").join(name).join("device")).unwrap();
            std::fs::write(root.join("block").join(name).join("size"), size).unwrap();
            std::fs::write(root.join("block").join(name).join("device/model"), model).unwrap();
        }
        let none = Drives::with(
            &root,
            root.join("block"),
            Box::new(|_| Err(io::ErrorKind::NotFound.into())),
        );
        let value = none.collect().unwrap();
        let names: Vec<_> = value["drives"].each().map(|row| row["model"].text()).collect();
        assert_eq!(names, ["Old disk", "Virtual disk"]);
        assert_eq!(value["drives"][1]["capacityBytes"], 2048 * 512);
        assert_eq!(none.others(&[("/dev/sda".into(), "sat".into())]).len(), 2);
    }

    /// `sudo` is needed: `cargo test --lib drives_here -- --ignored --nocapture`
    #[test]
    #[ignore = "reads the drives of this machine"]
    fn drives_here() {
        let root = place("here");
        let drives = Drives::new(&root);
        let since = Instant::now();
        let value = drives.read();
        println!("{} ms", since.elapsed().as_millis());
        for row in value["drives"].each() {
            println!(
                "{} {} {} {} {}",
                row["device"], row["model"], row["health"], row["temperature"], row["reasons"]
            );
        }
    }
}
