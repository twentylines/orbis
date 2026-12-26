//! Also part of the build script.

pub fn encode(bytes: &[u8], letters: &[u8; 64], padding: &str) -> String {
    let mut text = String::new();
    for part in bytes.chunks(3) {
        let value = part.iter().fold(0u32, |value, byte| value << 8 | u32::from(*byte)) << (8 * (3 - part.len()));
        for at in 0..=part.len() {
            text.push(char::from(letters[(value >> (18 - 6 * at) & 63) as usize]));
        }
        text.push_str(&padding.repeat(3 - part.len()));
    }
    text
}

pub const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
