//! Serves recovery with the certificates the proxy already uses, so the address looks the same as always.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::Arc;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use serde_json::{Value, json};

use crate::files;
use crate::http::invalid;
use crate::json::Json;

/// Collects the proxy's certificates into one private file for the unprivileged door.
pub fn collect(root: &Path) -> Value {
    let read = |path: &str| {
        fs::read_to_string(root.join(path))
            .ok()
            .filter(|text| text.len() < 4 << 20)
    };
    let mut pairs = Vec::new();
    if let (Some(cert), Some(key)) = (read("traefik/tls/cert.pem"), read("traefik/tls/key.pem")) {
        pairs.push(json!({ "names": [], "cert": cert, "key": key }));
    }
    if let Some(names) = crate::tailnet::Names::read(root) {
        let below = format!("*.{}", names.host);
        pairs.push(json!({ "names": [names.host, below], "cert": names.cert, "key": names.key }));
    }
    let acme: Value = read("traefik/shared/acme.json")
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    for resolver in acme.as_object().into_iter().flat_map(|resolvers| resolvers.values()) {
        for item in resolver["Certificates"].each() {
            let decode = |key: &str| {
                item[key]
                    .as_str()
                    .and_then(unbase64)
                    .and_then(|text| String::from_utf8(text).ok())
            };
            let names: Vec<&str> = std::iter::once(&item["domain"]["main"])
                .chain(item["domain"]["sans"].each())
                .filter_map(Value::as_str)
                .collect();
            if let (Some(cert), Some(key), false) = (decode("certificate"), decode("key"), names.is_empty()) {
                pairs.push(json!({ "names": names, "cert": cert, "key": key }));
            }
        }
    }
    Value::Array(pairs)
}

pub fn unbase64(text: &str) -> Option<Vec<u8>> {
    files::unpack_bits(text, 6, |byte| match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    })
}

#[derive(Debug)]
struct Certificates {
    named: BTreeMap<String, Arc<CertifiedKey>>,
    fallback: Arc<CertifiedKey>,
}

impl Certificates {
    fn find(&self, name: Option<&str>) -> Arc<CertifiedKey> {
        let exact = name.map(str::to_ascii_lowercase);
        let wildcard = exact
            .as_ref()
            .and_then(|name| name.split_once('.'))
            .map(|(_, parent)| format!("*.{parent}"));
        [exact, wildcard]
            .into_iter()
            .flatten()
            .find_map(|name| self.named.get(&name))
            .unwrap_or(&self.fallback)
            .clone()
    }
}

impl ResolvesServerCert for Certificates {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.find(hello.server_name()))
    }
}

#[expect(deprecated, reason = "ring keeps the binary small and builds for both architectures")]
pub fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// One damaged certificate is skipped. HTTPS is unavailable only if none can be used.
pub fn server(pairs: &Value) -> io::Result<Arc<rustls::ServerConfig>> {
    let provider = provider();
    let (mut named, mut fallback) = (BTreeMap::new(), None);
    for pair in pairs.each() {
        let load = || {
            let chain = CertificateDer::pem_slice_iter(pair["cert"].as_str()?.as_bytes())
                .collect::<Result<Vec<_>, _>>()
                .ok()?;
            let key = PrivateKeyDer::from_pem_slice(pair["key"].as_str()?.as_bytes()).ok()?;
            CertifiedKey::from_der(chain, key, &provider).ok().map(Arc::new)
        };
        let Some(key) = load() else { continue };
        for name in pair["names"].texts() {
            named.insert(name.to_ascii_lowercase(), key.clone());
        }
        fallback.get_or_insert(key);
    }
    let fallback = fallback.ok_or_else(|| invalid("No usable certificate"))?;
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(io::Error::other)?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(Certificates { named, fallback }));
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::process::Command;

    pub(crate) fn certificate(root: &Path, name: &str) -> (String, String) {
        let (cert, key) = (root.join(format!("{name}.crt")), root.join(format!("{name}.key")));
        let made = Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-days",
                "2",
            ])
            .args([
                "-subj",
                &format!("/CN={name}"),
                "-addext",
                &format!("subjectAltName=DNS:{name}"),
                "-addext",
                "basicConstraints=critical,CA:FALSE",
            ])
            .arg("-keyout")
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .output()
            .unwrap();
        assert!(made.status.success());
        (fs::read_to_string(cert).unwrap(), fs::read_to_string(key).unwrap())
    }

    fn encode(text: &str) -> String {
        let text = crate::passkey::encode(text.as_bytes())
            .replace('-', "+")
            .replace('_', "/");
        let length = text.len().next_multiple_of(4);
        format!("{text:=<length$}")
    }

    #[test]
    fn uses_the_proxy_certificates() {
        let root = crate::fake::Folder::new("tls");
        fs::create_dir_all(root.join("traefik/tls")).unwrap();
        fs::create_dir_all(root.join("traefik/shared")).unwrap();
        assert!(server(&collect(&root)).is_err());
        let (cert, key) = certificate(&root, "orbis.lan");
        fs::write(root.join("traefik/tls/cert.pem"), cert).unwrap();
        fs::write(root.join("traefik/tls/key.pem"), key).unwrap();
        let (cert, key) = certificate(&root, "home.example");
        let acme = json!({ "myresolver": { "Certificates": [
            { "domain": { "main": "broken.example" }, "certificate": "bm8=", "key": "bm8=" },
            { "domain": { "main": "home.example", "sans": ["*.home.example"] }, "certificate": encode(&cert), "key": encode(&key) },
        ] } });
        fs::write(root.join("traefik/shared/acme.json"), acme.to_string()).unwrap();
        let pairs = collect(&root);
        assert_eq!(pairs.as_array().unwrap().len(), 3);
        assert!(server(&pairs).is_ok(), "a damaged certificate is skipped");
        fs::write(root.join("traefik/shared/acme.json"), "{").unwrap();
        assert!(server(&collect(&root)).is_ok());
    }
}
