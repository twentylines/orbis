//! Checks a passkey without the dashboard. Core stores the public keys next to the password hashes.

use ring::signature::{ECDSA_P256_SHA256_ASN1, RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents, UnparsedPublicKey};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::base64;

#[derive(Clone, Deserialize)]
pub struct Passkey {
    pub id: String,
    /// The only name this passkey works on, as chosen by the browser that made it.
    pub host: String,
    #[serde(flatten)]
    key: Key,
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Key {
    Es256 { x: String, y: String },
    Rs256 { n: String, e: String },
}

pub struct Answer {
    pub id: String,
    pub challenge: String,
    client: Vec<u8>,
    origin: String,
    device: Vec<u8>,
    signature: Vec<u8>,
}

impl Answer {
    pub fn read(value: &Value) -> Option<Self> {
        let text = |name: &str| value[name].as_str();
        let client = decode(text("clientDataJSON")?)?;
        let said: Value = serde_json::from_slice(&client).ok()?;
        if said["type"] != "webauthn.get" || said["crossOrigin"] == true {
            return None;
        }
        Some(Self {
            id: text("id")?.to_owned(),
            challenge: said["challenge"].as_str()?.to_owned(),
            origin: said["origin"].as_str()?.to_owned(),
            client,
            device: decode(text("authenticatorData")?)?,
            signature: decode(text("signature")?)?,
        })
    }

    /// Only the browser fills in the origin, so a page elsewhere cannot pass on an answer meant for Orbis.
    fn is_from(&self, host: &str) -> bool {
        let rest = match self.origin.strip_prefix("https://") {
            Some(rest) => rest,
            None if host == "localhost" => self.origin.strip_prefix("http://").unwrap_or_default(),
            None => return false,
        };
        rest.strip_prefix(host).is_some_and(|port| {
            port.is_empty() || port.strip_prefix(':').is_some_and(|port| port.parse::<u16>().is_ok())
        })
    }

    pub fn is_by(&self, passkey: &Passkey) -> bool {
        const PRESENT_AND_VERIFIED: u8 = 0b101;
        let ours = Sha256::digest(passkey.host.as_bytes());
        if !self.is_from(&passkey.host)
            || self.device.len() < 37
            || self.device[..32] != ours[..]
            || self.device[32] & PRESENT_AND_VERIFIED != PRESENT_AND_VERIFIED
        {
            return false;
        }
        let mut signed = self.device.clone();
        signed.extend(Sha256::digest(&self.client));
        match &passkey.key {
            Key::Es256 { x, y } => {
                let (Some(x), Some(y)) = (decode(x), decode(y)) else {
                    return false;
                };
                let point = [&[4], x.as_slice(), &y].concat();
                UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point)
                    .verify(&signed, &self.signature)
                    .is_ok()
            }
            Key::Rs256 { n, e } => {
                let (Some(n), Some(e)) = (decode(n), decode(e)) else {
                    return false;
                };
                RsaPublicKeyComponents { n, e }
                    .verify(&RSA_PKCS1_2048_8192_SHA256, &signed, &self.signature)
                    .is_ok()
            }
        }
    }
}

const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn encode(bytes: &[u8]) -> String {
    base64::encode(bytes, LETTERS, "")
}

pub fn decode(text: &str) -> Option<Vec<u8>> {
    let value = |letter| LETTERS.iter().position(|one| *one == letter).map(|at| at as u8);
    let bytes = crate::files::unpack_bits(text, 6, value)?;
    // Only the one right way to write these bytes counts.
    (encode(&bytes) == text).then_some(bytes)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair};
    use serde_json::json;

    pub struct Device(EcdsaKeyPair);

    impl Device {
        pub fn make() -> Self {
            let random = SystemRandom::new();
            let kind = &ECDSA_P256_SHA256_ASN1_SIGNING;
            let key = EcdsaKeyPair::generate_pkcs8(kind, &random).unwrap();
            Self(EcdsaKeyPair::from_pkcs8(kind, key.as_ref(), &random).unwrap())
        }

        pub fn stored(&self, host: &str) -> Value {
            let point = self.0.public_key().as_ref();
            json!({ "id": "one", "host": host, "kind": "es256", "x": encode(&point[1..33]), "y": encode(&point[33..]) })
        }

        pub fn answer(&self, challenge: &str, origin: &str, host: &str, flags: u8) -> Value {
            let client = json!({ "type": "webauthn.get", "challenge": challenge, "origin": origin }).to_string();
            let mut device = Sha256::digest(host.as_bytes()).to_vec();
            device.extend([flags, 0, 0, 0, 0]);
            let signed = [device.clone(), Sha256::digest(&client).to_vec()].concat();
            let signature = self.0.sign(&SystemRandom::new(), &signed).unwrap();
            json!({ "id": "one", "clientDataJSON": encode(client.as_bytes()), "authenticatorData": encode(&device), "signature": encode(signature.as_ref()) })
        }
    }

    #[test]
    fn text_goes_there_and_back() {
        for size in 0..40 {
            let bytes: Vec<u8> = (0..size)
                .map(|one: u8| one.wrapping_mul(37).wrapping_add(250))
                .collect();
            assert_eq!(decode(&encode(&bytes)), Some(bytes));
        }
        assert_eq!(encode(b"\xfb\xff\xfe"), "-__-");
        assert!(decode("a+b=").is_none());
    }

    #[test]
    fn only_the_right_device_on_the_right_address_counts() {
        let device = Device::make();
        let stored: Passkey = serde_json::from_value(device.stored("orbis.test")).unwrap();
        let good = |value: Value| Answer::read(&value).is_some_and(|answer| answer.is_by(&stored));
        assert!(good(device.answer("a", "https://orbis.test", "orbis.test", 5)));
        assert!(good(device.answer("a", "https://orbis.test:8443", "orbis.test", 5)));
        for origin in [
            "http://orbis.test",
            "https://orbis.test.evil.example",
            "https://evil.example",
            "https://orbis.test:x",
        ] {
            assert!(!good(device.answer("a", origin, "orbis.test", 5)), "{origin}");
        }
        assert!(!good(device.answer("a", "https://orbis.test", "other.test", 5)));
        assert!(!good(device.answer("a", "https://orbis.test", "orbis.test", 1)));
        assert!(!good(Device::make().answer("a", "https://orbis.test", "orbis.test", 5)));
        let mut changed = device.answer("a", "https://orbis.test", "orbis.test", 5);
        changed["clientDataJSON"] = device.answer("b", "https://orbis.test", "orbis.test", 5)["clientDataJSON"].clone();
        assert!(!good(changed));
    }
}
