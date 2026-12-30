//! What a server that Orbis Setup made shows on its own display.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::Arc;
use std::time::SystemTime;

use orbis_screen::field::{App, Picture};
use orbis_screen::server::Server;
use orbis_screen::tty;
use serde_json::Value;
use zune_core::bytestream::ZCursor;
use zune_core::colorspace::ColorSpace;
use zune_core::options::DecoderOptions;

use crate::backup::folder;
use crate::config::Config;
use crate::docker::Docker;
use crate::files;
use crate::host::ssh;
use crate::json::Json;

/// The owner is the first account that arranged a desktop.
fn preferences(root: &Path) -> Option<Value> {
    let mut all: Vec<(u64, std::path::PathBuf)> = std::fs::read_dir(root.join("state/desktop"))
        .ok()?
        .flatten()
        .filter_map(|item| {
            Some((
                item.file_name().to_str()?.strip_suffix(".json")?.parse().ok()?,
                item.path(),
            ))
        })
        .collect();
    all.sort_unstable();
    all.iter().find_map(|(_, path)| files::load(path, 1 << 20))
}

const SIDE: usize = 128;

/// The pictures of the apps, small and square. Each is read again only when its file changes.
#[derive(Default)]
struct Pictures(RefCell<BTreeMap<String, Known>>);

type Known = (SystemTime, Option<Arc<Picture>>);

impl Pictures {
    fn of(&self, root: Option<&Path>, urn: &str) -> Option<Arc<Picture>> {
        let (root, folder) = (root?, folder(urn)?);
        let (name, store) = urn.split_once(':')?;
        let homes = [
            root.join("apps").join(folder),
            root.join("repos").join(store).join("apps").join(name),
        ];
        let (path, changed) = ["logo.jpg", "icon.png", "icon.jpg"].iter().find_map(|file| {
            homes.iter().find_map(|home| {
                let path = home.join("metadata").join(file);
                let changed = std::fs::symlink_metadata(&path).ok()?.modified().ok()?;
                Some((path, changed))
            })
        })?;
        let mut known = self.0.borrow_mut();
        match known.get(urn) {
            Some((at, picture)) if *at == changed => picture.clone(),
            _ => {
                let picture = read(&path)
                    .ok()
                    .and_then(|bytes| std::panic::catch_unwind(|| decode(&bytes)).ok()?)
                    .map(Arc::new);
                known.insert(urn.to_owned(), (changed, picture.clone()));
                picture
            }
        }
    }
}

fn read(path: &Path) -> io::Result<Vec<u8>> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let mut bytes = Vec::new();
    if file.metadata()?.is_file() {
        file.take(2 << 20).read_to_end(&mut bytes)?;
    }
    Ok(bytes)
}

fn decode(bytes: &[u8]) -> Option<Picture> {
    let options = DecoderOptions::new_safe()
        .set_max_width(2048)
        .set_max_height(2048)
        .set_strict_mode(false);
    let (px, w, h, parts) = if bytes.starts_with(b"\x89PNG") {
        let options = options.png_set_strip_to_8bit(true).png_set_add_alpha_channel(true);
        let mut png = zune_png::PngDecoder::new_with_options(ZCursor::new(bytes), options);
        let px = png.decode_raw().ok()?;
        let (w, h) = png.dimensions()?;
        (px, w, h, png.colorspace()?.num_components())
    } else {
        let options = options.jpeg_set_out_colorspace(ColorSpace::RGB);
        let mut jpeg = zune_jpeg::JpegDecoder::new_with_options(ZCursor::new(bytes), options);
        let px = jpeg.decode().ok()?;
        let (w, h) = jpeg.dimensions()?;
        (px, w, h, 3)
    };
    let side = w.min(h);
    if side == 0 || px.len() < w * h * parts {
        return None;
    }
    let (left, top) = ((w - side) / 2, (h - side) / 2);
    let span = |i: usize| (i * side / SIDE, ((i + 1) * side / SIDE).max(i * side / SIDE + 1));
    let mut small = Vec::with_capacity(SIDE * SIDE);
    for (ya, yb) in (0..SIDE).map(span) {
        for (xa, xb) in (0..SIDE).map(span) {
            let (mut sum, mut solid) = ([0u32; 3], 0u32);
            for y in ya..yb {
                for x in xa..xb {
                    let at = ((top + y) * w + left + x) * parts;
                    let p = &px[at..at + parts];
                    let (rgb, a) = match *p {
                        [l] => ([l; 3], 255),
                        [l, a] => ([l; 3], a),
                        [r, g, b] => ([r, g, b], 255),
                        [r, g, b, a, ..] => ([r, g, b], a),
                        [] => return None,
                    };
                    solid += u32::from(a);
                    for (sum, part) in sum.iter_mut().zip(rgb) {
                        *sum += u32::from(part) * u32::from(a);
                    }
                }
            }
            let [r, g, b] = sum.map(|part| part / solid.max(1));
            small.push((solid / ((yb - ya) * (xb - xa)) as u32) << 24 | r << 16 | g << 8 | b);
        }
    }
    Some(Picture { side: SIDE, px: small })
}

fn learn(config: &Config, docker: &Docker, pictures: &Pictures) -> Server {
    let mut server = Server {
        switch: ssh::offered(),
        ..tty::machine()
    };
    let Some(saved) = config.root.as_deref().and_then(preferences) else {
        return server;
    };
    server.look = saved["preset"].as_str().map(str::to_owned);
    let name = saved["serverName"].text().trim();
    server.name = Some(if name.is_empty() || name == "Server" {
        "Orbis".to_owned()
    } else {
        name.chars().filter(|letter| !letter.is_control()).take(60).collect()
    });
    if let Ok(containers) = docker.list() {
        let mut found: BTreeMap<&str, bool> = BTreeMap::new();
        for container in &containers {
            if container.label("runtipi.managed") == Some("true")
                && let Some(urn) = container.label("runtipi.appurn")
            {
                *found.entry(urn).or_default() |= container.state == "running";
            }
        }
        server.apps = found
            .into_iter()
            .map(|(urn, running)| App {
                name: urn.to_owned(),
                running,
                picture: pictures.of(config.root.as_deref(), urn),
            })
            .collect();
    }
    server
}

pub fn work(arguments: &[String]) -> io::Result<()> {
    let has = |word: &str| arguments.iter().any(|value| value == word);
    if has("--check") {
        println!("{}", tty::SIGN);
        return Ok(());
    }
    let config = Config::load();
    let docker = Docker::context(&config.context);
    let pictures = Pictures::default();
    tty::run(has("--still"), has("--alone"), move || {
        learn(&config, &docker, &pictures)
    })
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    #[test]
    fn the_name_and_the_look_come_from_the_first_account() {
        let root = std::env::temp_dir().join(format!("orbis-screen-{}", std::process::id()));
        let folder = root.join("state/desktop");
        std::fs::create_dir_all(&folder).unwrap();
        let config = Config {
            root: Some(root.clone()),
            context: "default".into(),
            state: root.clone(),
            releases: None,
            denied: false,
        };
        let docker = Docker::at(root.join("no.sock"));
        assert_eq!(learn(&config, &docker, &Pictures::default()).name, None);
        std::fs::write(folder.join("10.json"), r#"{"serverName":"Later"}"#).unwrap();
        std::fs::write(folder.join("2.json"), r#"{"serverName":"Attic","preset":"ocean"}"#).unwrap();
        std::fs::write(folder.join("shared.json"), "{}").unwrap();
        let server = learn(&config, &docker, &Pictures::default());
        assert_eq!(
            (server.name.as_deref(), server.look.as_deref()),
            (Some("Attic"), Some("ocean"))
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pictures_of_apps_become_small_squares_and_damaged_ones_are_left_out() {
        let png = |w: u32, h: u32, px: &[u8]| {
            let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
            let mut part = |name: &[u8], data: &[u8]| {
                let mut crc = flate2::Crc::new();
                crc.update(name);
                crc.update(data);
                out.extend((data.len() as u32).to_be_bytes());
                out.extend([name, data].concat());
                out.extend(crc.sum().to_be_bytes());
            };
            part(
                b"IHDR",
                &[&w.to_be_bytes()[..], &h.to_be_bytes(), &[8, 6, 0, 0, 0]].concat(),
            );
            let rows: Vec<u8> = px.chunks(w as usize * 4).flat_map(|row| [&[0], row].concat()).collect();
            let mut packed = flate2::write::ZlibEncoder::new(vec![], flate2::Compression::fast());
            packed.write_all(&rows).unwrap();
            part(b"IDAT", &packed.finish().unwrap());
            part(b"IEND", &[]);
            out
        };
        let (red, clear, blue) = ([255, 0, 0, 255], [0, 0, 0, 0], [0, 0, 255, 255]);
        let picture = decode(&png(4, 2, &[blue, red, clear, blue, blue, red, clear, blue].concat())).unwrap();
        assert_eq!((picture.side, picture.px.len()), (SIDE, SIDE * SIDE));
        assert_eq!((picture.px[0], picture.px[SIDE - 1]), (0xffff_0000, 0));
        let whole = png(1, 1, &red);
        for damaged in [
            &b""[..],
            b"no picture",
            b"\xff\xd8\xff",
            &whole[..20],
            &png(5000, 1, &red.repeat(5000)),
        ] {
            assert!(decode(damaged).is_none());
        }
    }

    #[test]
    #[ignore = "needs a folder with pictures"]
    fn real_pictures_can_be_read() {
        let folder = std::env::var("PICTURES").unwrap();
        let (mut good, mut bad) = (0, vec![]);
        for item in files::items(folder) {
            match read(&item.path()).ok().and_then(|bytes| decode(&bytes)) {
                Some(_) => good += 1,
                None => bad.push(item.file_name()),
            }
        }
        println!("{good} read, not: {bad:?}");
    }
}
