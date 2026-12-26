//! Puts the recovery page inside the program, so it can never be missing or out of step.

use std::io::Write;
use std::path::PathBuf;
use std::{env, fs};

use sha2::{Digest, Sha256};

#[path = "src/base64.rs"]
mod base64;

/// The keys this program trusts. A lab build can name its own instead.
fn publishers() -> String {
    println!("cargo:rerun-if-env-changed=ORBIS_PUBLISHERS");
    println!("cargo:rerun-if-changed=publishers");
    if let Some(keys) = env::var("ORBIS_PUBLISHERS").ok().filter(|keys| !keys.is_empty()) {
        return keys;
    }
    let list = fs::read_to_string("publishers").expect("the list of publishers");
    let keys: Vec<&str> = list
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect();
    for key in &keys {
        assert!(
            key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "{key} is not a public key"
        );
    }
    keys.join(",")
}

fn main() {
    println!("cargo:rustc-env=ORBIS_PUBLISHERS={}", publishers());
    println!("cargo:rerun-if-env-changed=ORBIS_PAGE");
    let path = env::var_os("ORBIS_PAGE").map_or_else(|| PathBuf::from("page/stub.html"), PathBuf::from);
    println!("cargo:rerun-if-changed={}", path.display());
    let page = fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let mut hashes = String::new();
    let mut rest = page.as_str();
    while let Some(start) = rest.find("<script") {
        let open = start + rest[start..].find('>').expect("a complete script tag") + 1;
        assert!(
            !rest[start..open].contains("src="),
            "the page must not load other files"
        );
        let end = open + rest[open..].find("</script>").expect("a closed script");
        hashes += &format!(
            " 'sha256-{}'",
            base64::encode(&Sha256::digest(&rest[open..end]), base64::LETTERS, "=")
        );
        rest = &rest[end..];
    }
    let policy = format!(
        "default-src 'none'; script-src{hashes}; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:; \
         connect-src 'self'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'"
    );
    let output = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    println!("cargo:rerun-if-changed=cards");
    let cards = fs::read_to_string("cards").expect("the names of graphics cards");
    for (name, text) in [("page.gz", &page), ("cards.gz", &cards)] {
        let mut packed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        packed.write_all(text.as_bytes()).expect("memory");
        fs::write(output.join(name), packed.finish().expect("memory")).expect("OUT_DIR");
    }
    fs::write(output.join("policy"), policy).expect("OUT_DIR");
}
