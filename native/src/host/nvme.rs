//! What older versions of smartctl do not say about an NVMe drive, asked from the drive itself.

use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;

use serde_json::{Value, json};

const ADMIN: u64 = 0xc048_4e41;
const EVERY: u32 = 0xffff_ffff;

#[repr(C)]
#[derive(Default)]
struct Command {
    opcode: u8,
    flags: u8,
    reserved: u16,
    namespace: u32,
    words: [u32; 2],
    metadata: u64,
    address: u64,
    metadata_length: u32,
    length: u32,
    more: [u32; 6],
    timeout: u32,
    result: u32,
}

const _: () = assert!(size_of::<Command>() == 72);

fn open(device: &str) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(device)
}

fn send(drive: &File, opcode: u8, namespace: u32, first: u32, answer: &mut [u8]) -> io::Result<()> {
    let mut command = Command {
        opcode,
        namespace,
        address: if answer.is_empty() {
            0
        } else {
            answer.as_mut_ptr() as u64
        },
        length: answer.len() as u32,
        more: [first, 0, 0, 0, 0, 0],
        timeout: 5000,
        ..Command::default()
    };
    match unsafe { libc::ioctl(drive.as_raw_fd(), ADMIN as _, &mut command) } {
        0 => Ok(()),
        code if code < 0 => Err(io::Error::last_os_error()),
        code => Err(io::Error::other(format!("The drive answered {code:#x}."))),
    }
}

/// The self-test log in the words of smartctl.
fn log(page: &[u8]) -> Value {
    let running = page[0] & 15;
    let mut value = json!({ "current_self_test_operation": { "value": running }, "table": [] });
    if running > 0 {
        value["current_self_test_completion_percent"] = (page[1] & 127).into();
    }
    let rows = page[4..]
        .as_chunks::<28>()
        .0
        .iter()
        .filter(|row| row[0] & 15 != 15 && row[0] >> 4 != 0);
    value["table"] = rows
        .map(|row| {
            let kind = match row[0] >> 4 {
                1 => "Short",
                2 => "Extended",
                _ => "Vendor specific",
            };
            let result = match row[0] & 15 {
                0 => "Completed without error",
                1 => "Aborted: Self-test command",
                2 => "Aborted: Controller Reset",
                3 => "Aborted: Namespace removed",
                4 => "Aborted: Format NVM command",
                5 => "Fatal or unknown test error",
                6 => "Completed: unknown failed segment",
                7 => "Completed: failed segments",
                9 => "Aborted: sanitize operation",
                _ => "Aborted: unknown reason",
            };
            let hours = u64::from_le_bytes(std::array::from_fn(|at| row[4 + at]));
            json!({
                "self_test_code": { "string": kind }, "power_on_hours": hours,
                "self_test_result": { "value": row[0] & 15, "string": result },
            })
        })
        .collect();
    value
}

fn supports(identity: &[u8]) -> bool {
    identity[256] & 0x10 != 0
}

/// Adds whether the drive can test itself, and its log where smartctl does not know it yet.
pub(super) fn complete(data: &mut Value, device: &str) {
    let known = data["nvme_optional_admin_commands"]["self_test"].is_boolean();
    let logged = data["nvme_self_test_log"].is_object();
    if (known && logged) || !device.starts_with("/dev/nvme") {
        return;
    }
    let Ok(drive) = open(device) else { return };
    let mut identity = vec![0; 4096];
    if send(&drive, 0x06, 0, 1, &mut identity).is_err() {
        return;
    }
    let able = supports(&identity);
    data["nvme_optional_admin_commands"]["self_test"] = able.into();
    let mut page = [0; 564];
    if able && !logged && send(&drive, 0x02, EVERY, (564 / 4 - 1) << 16 | 0x06, &mut page).is_ok() {
        data["nvme_self_test_log"] = log(&page);
    }
}

/// Starts or stops a test like smartctl 7.4 does.
pub(super) fn test(device: &str, kind: &str) -> io::Result<()> {
    let code = match kind {
        "short" => 1,
        "long" => 2,
        _ => 15,
    };
    send(&open(device)?, 0x14, EVERY, code, &mut [])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_log_of_the_drive() {
        let mut page = [0xff; 564];
        page[..4].copy_from_slice(&[1, 40, 0, 0]);
        page[4..32].fill(0);
        page[4] = 0x10;
        page[8..10].copy_from_slice(&14_476_u16.to_le_bytes());
        page[32..60].fill(0);
        page[32] = 0x27;
        let log = log(&page);
        assert_eq!(log["current_self_test_operation"]["value"], 1);
        assert_eq!(log["current_self_test_completion_percent"], 40);
        assert_eq!(log["table"].as_array().unwrap().len(), 2);
        assert_eq!(log["table"][0]["power_on_hours"], 14_476);
        assert_eq!(log["table"][0]["self_test_result"]["string"], "Completed without error");
        assert_eq!(log["table"][1]["self_test_code"]["string"], "Extended");
        assert_eq!(log["table"][1]["self_test_result"]["value"], 7);
        let mut identity = vec![0; 4096];
        identity[256] = 0x17;
        assert!(supports(&identity));
        identity[256] = 0x07;
        assert!(!supports(&identity));
    }

    #[test]
    #[ignore = "Asks a drive of this computer."]
    fn this_drive() {
        let mut data = json!({});
        complete(
            &mut data,
            &std::env::var("ORBIS_DRIVE").unwrap_or("/dev/nvme0n1".into()),
        );
        println!("{data}");
    }
}
