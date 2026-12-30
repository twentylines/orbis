//! The hardware addresses of devices on the same networks, as the kernel knows them.

use std::collections::BTreeMap;
use std::net::IpAddr;
use std::time::Duration;

use serde_json::{Value, json};

use crate::command;

const ARP: &str = "/proc/net/arp";

fn keep(found: &mut BTreeMap<String, String>, address: &str, mac: &str) {
    let Ok(address) = address.parse::<IpAddr>() else { return };
    let mac = mac.to_ascii_lowercase();
    if mac.len() == 17 && mac != "00:00:00:00:00:00" {
        found.insert(address.to_string(), mac);
    }
}

fn four(found: &mut BTreeMap<String, String>, table: &str) {
    for line in table.lines().skip(1) {
        let words: Vec<&str> = line.split_whitespace().collect();
        if let [address, _, flags, mac, ..] = words[..]
            && flags != "0x0"
        {
            keep(found, address, mac);
        }
    }
}

fn six(found: &mut BTreeMap<String, String>, table: &str) {
    for line in table.lines() {
        let words: Vec<&str> = line.split_whitespace().collect();
        if let (Some(address), Some(at)) = (words.first(), words.iter().position(|word| *word == "lladdr"))
            && let Some(mac) = words.get(at + 1)
        {
            keep(found, address, mac);
        }
    }
}

pub(super) fn read() -> Value {
    let mut found = BTreeMap::new();
    four(&mut found, &std::fs::read_to_string(ARP).unwrap_or_default());
    let said = command::output("ip", &["-6", "neigh", "show"], 256 << 10, Duration::from_millis(500));
    if let Ok(text) = said.and_then(|said| said.good("ip")) {
        six(&mut found, &String::from_utf8_lossy(&text));
    }
    json!({ "neighbours": found })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_tables_of_the_kernel() {
        let mut found = BTreeMap::new();
        four(
            &mut found,
            "IP address       HW type     Flags       HW address            Mask     Device\n\
             192.168.1.23     0x1         0x2         A4:83:E7:12:9F:C0     *        eth0\n\
             192.168.1.99     0x1         0x0         00:00:00:00:00:00     *        eth0\n",
        );
        six(
            &mut found,
            "fe80::1 dev eth0 lladdr 9c:05:d6:00:11:22 router REACHABLE\n2001:db8::7 dev eth0 FAILED\n",
        );
        let shown: Vec<_> = found
            .iter()
            .map(|(address, mac)| (address.as_str(), mac.as_str()))
            .collect();
        assert_eq!(
            shown,
            [("192.168.1.23", "a4:83:e7:12:9f:c0"), ("fe80::1", "9c:05:d6:00:11:22")]
        );
    }
}
