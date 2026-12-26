use super::*;
use crate::web::Web;

const LIMIT: u64 = 768 << 20;
const CLAUDE_RELEASES: &str = "https://downloads.claude.ai/claude-code-releases";

fn release(web: &Web, claude: bool) -> io::Result<(String, String)> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => {
            if claude {
                "x64"
            } else {
                "x86_64"
            }
        }
        "aarch64" => {
            if claude {
                "arm64"
            } else {
                "aarch64"
            }
        }
        _ => return Err(refuse("This processor is not supported.")),
    };
    let read = |url: &str| -> io::Result<Value> { Ok(serde_json::from_str(&web.text(url, 2 << 20)?)?) };
    let invalid = || refuse("The maker did not publish a checksum for this processor.");
    let (url, sum) = if claude {
        let latest = web.text(&format!("{CLAUDE_RELEASES}/latest"), 64)?;
        let version = latest.trim();
        if version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
            return Err(refuse("Anthropic returned an invalid version."));
        }
        let base = format!("{CLAUDE_RELEASES}/{version}");
        let manifest = read(&format!("{base}/manifest.json"))?;
        let platform = format!("linux-{arch}");
        (
            format!("{base}/{platform}/claude"),
            manifest["platforms"][platform]["checksum"].text().to_owned(),
        )
    } else {
        let release = read("https://api.github.com/repos/openai/codex/releases/latest")?;
        let name = format!("codex-{arch}-unknown-linux-musl.tar.gz");
        let asset = release["assets"]
            .each()
            .find(|item| item["name"] == name)
            .ok_or_else(invalid)?;
        let url = asset["browser_download_url"].text();
        if !url.starts_with("https://github.com/openai/codex/releases/download/rust-v") || !url.ends_with(&name) {
            return Err(refuse("OpenAI returned an unexpected download address."));
        }
        (
            url.to_owned(),
            asset["digest"]
                .text()
                .strip_prefix("sha256:")
                .ok_or_else(invalid)?
                .to_owned(),
        )
    };
    if sum.len() != 64 || !sum.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    Ok((url, sum))
}

fn unpack(input: File, output: &mut File) -> io::Result<()> {
    let mut data = flate2::read::GzDecoder::new(input);
    let mut header = [0; 512];
    data.read_exact(&mut header)?;
    let name = format!("codex-{}-unknown-linux-musl", std::env::consts::ARCH);
    let size = std::str::from_utf8(&header[124..136])
        .ok()
        .and_then(|s| u64::from_str_radix(s.trim_matches(['\0', ' ']), 8).ok());
    let Some(size) = size.filter(|s| *s > 0 && *s <= LIMIT) else {
        return Err(refuse("The Codex archive has an invalid size."));
    };
    if header.split(|b| *b == 0).next() != Some(name.as_bytes())
        || !matches!(header[156], 0 | b'0')
        || io::copy(&mut data.take(size), output)? != size
    {
        return Err(refuse("The Codex archive did not contain the expected program."));
    }
    Ok(())
}

impl Assistant {
    pub(super) fn managed(&self, program: &Program) -> Account {
        Account {
            name: "nobody".into(),
            id: 0,
            group: 0,
            home: self.copies.join(program.id),
        }
    }

    pub fn manage(&self, body: &Value, stream: &UnixStream) -> io::Result<Value> {
        let program = PROGRAMS
            .into_iter()
            .find(|p| p.id == body["program"])
            .ok_or_else(|| refuse("Unknown program."))?;
        self.discard();
        let _one = self
            .installing
            .try_lock()
            .map_err(|_| refuse("Another program is being installed. Try again shortly."))?;
        let home = self.managed(program).home;
        let path = home.join("program");
        let action = body["action"].text();
        if action == "remove" {
            let removed = self.copies.join("removed");
            if removed.exists() {
                fs::remove_dir_all(&removed)?;
            }
            if home.try_exists()? {
                fs::rename(&home, &removed)?;
                files::certain(&home)?;
                fs::remove_dir_all(removed)?;
            }
            let _one = files::locked(&self.copying);
            self.forget(program.id);
            files::locked(&self.known).clear();
            return Ok(json!({"removed":true}));
        }
        if !matches!(action, "install" | "update") || path.try_exists()? != (action == "update") {
            return Err(refuse("The installation changed. Refresh and try again."));
        }
        files::directory(&self.copies, 0o700)?;
        files::directory(&home, 0o700)?;
        let fresh = home.join("new");
        let packed = home.join("download");
        let claude = program.id == CLAUDE.id;
        let stage = if claude { &fresh } else { &packed };
        let write = |path: &Path| {
            File::options()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW)
                .open(path)
        };
        let connected = || {
            if ready([stream.as_raw_fd(), -1, -1], Duration::ZERO)[0] {
                Err(io::Error::from(io::ErrorKind::ConnectionAborted))
            } else {
                Ok(())
            }
        };
        let result = (|| {
            let web = Web::default();
            let (url, sum) = release(&web, claude)?;
            let mut download = web.download(&url, |_, _| {})?.take(LIMIT + 1);
            let mut file = write(stage)?;
            let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
            let mut buf = vec![0; 128 << 10];
            loop {
                connected()?;
                let n = download.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                digest.update(&buf[..n]);
                file.write_all(&buf[..n])?;
            }
            if crate::package::hex(digest.finish()) != sum {
                return Err(refuse("The download did not match the maker’s checksum. Try again."));
            }
            if !claude {
                file = write(&fresh)?;
                unpack(File::open(&packed)?, &mut file)?;
            }
            file.set_permissions(PermissionsExt::from_mode(0o555))?;
            file.sync_all()?;
            drop(file);
            self.hashed(fresh.clone())?;
            connected()?;
            fs::rename(&fresh, &path)?;
            files::certain(&path)?;
            Ok(json!({"installed":true}))
        })();
        let _ = fs::remove_file(fresh);
        let _ = fs::remove_file(packed);
        result
    }
}
