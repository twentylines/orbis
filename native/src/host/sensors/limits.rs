//! The heat at which a chip slows down, for those that do not tell it next to their temperature.

use std::collections::HashMap;

/// What AMD states for its processors. The chip itself does not tell.
pub(super) fn processor(list: &str) -> Option<f64> {
    let (_, name) = list
        .lines()
        .find_map(|line| line.strip_prefix("model name")?.split_once(':'))?;
    let model = name.trim().strip_prefix("AMD Ryzen ")?.split(' ').nth(1)?;
    let kind = model.trim_start_matches(|letter: char| letter.is_ascii_digit());
    match (model.as_bytes().first()?, model.len() - kind.len(), kind) {
        (b'7', 4, "X3D") => Some(89.0),
        (b'7' | b'9', 4, "" | "F" | "X" | "X3D") => Some(95.0),
        _ => None,
    }
}

/// The place of a card as the kernel writes it. The tool of NVIDIA writes more zeros in front.
pub(super) fn place(bus: &str) -> Option<String> {
    let (zeros, place) = bus.split_once(':')?;
    let domain = u32::from_str_radix(zeros, 16).ok()?;
    Some(format!("{domain:04x}:{}", place.to_ascii_lowercase()))
}

/// Older cards of NVIDIA tell it only in the long report of the tool.
pub(super) fn reported(text: &str) -> HashMap<String, f64> {
    let mut limits = HashMap::new();
    let mut card = None;
    for line in text.lines() {
        if let Some(bus) = line.strip_prefix("GPU ") {
            card = place(bus.trim());
        } else if let Some((name, value)) = line.split_once(':')
            && name.trim() == "GPU Max Operating Temp"
            && let Some(degrees) = value.trim().strip_suffix(" C").and_then(|value| value.parse().ok())
            && let Some(card) = &card
        {
            limits.insert(card.clone(), degrees);
        }
    }
    limits
}
