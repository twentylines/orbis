//! The first text console of a PC, used as a picture.
use crate::{
    canvas::{Canvas, Type},
    server::{H, Server, Show, State, W},
};
use std::{
    fs::{self, File, OpenOptions},
    io::{Error, Read, Result, Write},
    os::{fd::AsRawFd, unix::process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const STATE: &str = "/run/orbis-start/screen";
const WISH: &str = "/run/orbis-start/windows";
const FRONT: &str = "/sys/class/tty/tty0/active";
const NEWEST: &str = "/usr/local/bin/orbis";
/// What a program answers that can take over this screen.
pub const SIGN: &str = "orbis-screen 1";
const FBIOGET_VSCREENINFO: libc::c_ulong = 0x4600;
const FBIOGET_FSCREENINFO: libc::c_ulong = 0x4602;
const EVIOCGKEY_4: libc::c_ulong = 0x80044518;
const KEY_W: u32 = 17;
const WINDOWS_HOLD: f32 = 3.;

fn in_front() -> bool {
    fs::read_to_string(FRONT).map_or(true, |t| t.trim() == "tty1")
}

fn w_down(device: &File) -> bool {
    let mut keys = 0u32;
    let n = unsafe { libc::ioctl(device.as_raw_fd(), EVIOCGKEY_4 as _, &mut keys) };
    n == 4 && keys & (1 << KEY_W) != 0
}

fn held_keyboard() -> Option<File> {
    fs::read_dir("/dev/input")
        .ok()?
        .flatten()
        .filter(|e| e.file_name().as_encoded_bytes().starts_with(b"event"))
        .filter_map(|e| File::open(e.path()).ok())
        .find(w_down)
}

struct Display {
    at: *mut u8,
    size: usize,
    w: usize,
    h: usize,
    line: usize,
    fix: [u8; 80],
}

impl Display {
    fn open(prev: Option<&Self>) -> Result<Option<Self>> {
        let file = OpenOptions::new().read(true).write(true).open("/dev/fb0")?;
        let (mut var, mut fix) = ([0u32; 40], [0u8; 80]);
        unsafe {
            if libc::ioctl(file.as_raw_fd(), FBIOGET_VSCREENINFO as _, var.as_mut_ptr()) < 0
                || libc::ioctl(file.as_raw_fd(), FBIOGET_FSCREENINFO as _, fix.as_mut_ptr()) < 0
            {
                return Err(Error::last_os_error());
            }
        }
        let (w, h, bits) = (var[0] as usize, var[1] as usize, var[6]);
        let line = u32::from_ne_bytes(fix[48..52].try_into().unwrap()) as usize;
        let memory = u32::from_ne_bytes(fix[24..28].try_into().unwrap()) as usize;
        if bits != 32 || var[8] != 16 || w < 320 || h == 0 || line < w * 4 || line * h > memory {
            return Err(Error::other("this display has another format"));
        }
        if prev.is_some_and(|d| (d.w, d.h, d.line, d.fix) == (w, h, line, fix)) {
            return Ok(None);
        }
        let size = line * h;
        let at = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                size,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        if at == libc::MAP_FAILED {
            return Err(Error::last_os_error());
        }
        Ok(Some(Self {
            at: at.cast(),
            size,
            w,
            h,
            line,
            fix,
        }))
    }

    fn show(&self, px: &[u32]) {
        for (y, row) in px.chunks_exact(self.w).enumerate() {
            debug_assert!((y + 1) * self.line <= self.size);
            unsafe { std::ptr::copy_nonoverlapping(row.as_ptr().cast::<u8>(), self.at.add(y * self.line), self.w * 4) };
        }
    }
}

impl Drop for Display {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.at.cast(), self.size) };
    }
}

struct Keys {
    tty: File,
    before: libc::termios,
}

impl Keys {
    fn open() -> Result<Self> {
        let tty = OpenOptions::new().read(true).write(true).open("/dev/tty")?;
        let fd = tty.as_raw_fd();
        unsafe {
            let mut before: libc::termios = std::mem::zeroed();
            libc::tcgetattr(fd, &mut before);
            let mut raw = before;
            raw.c_lflag &= !(libc::ICANON | libc::ECHO);
            (raw.c_cc[libc::VMIN], raw.c_cc[libc::VTIME]) = (0, 0);
            libc::tcsetattr(fd, libc::TCSANOW, &raw);
            // Not graphics mode: that would lock the way to the text logins on Alt+F2.
            let _ = (&tty).write_all(b"\x1b[?25l\x1b[2J");
            Ok(Self { tty, before })
        }
    }

    fn key(&mut self) -> Option<u8> {
        let mut b = [0; 16];
        match self.tty.read(&mut b).ok()? {
            n if n > 1 && b[0] == 27 => None,
            n => b[..n].first().map(u8::to_ascii_lowercase),
        }
    }

    fn wait(&self) {
        let mut tty = libc::pollfd {
            fd: self.tty.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        unsafe { libc::poll(&mut tty, 1, 100) };
    }
}

impl Drop for Keys {
    fn drop(&mut self) {
        unsafe { libc::tcsetattr(self.tty.as_raw_fd(), libc::TCSANOW, &self.before) };
    }
}

fn newest() -> Option<PathBuf> {
    fs::canonicalize(NEWEST).ok()
}

fn can_draw(program: &Path) -> bool {
    let run = || {
        let mut child = Command::new(program)
            .args(["screen", "--check"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let end = Instant::now() + Duration::from_secs(5);
        while child.try_wait().ok()?.is_none() {
            if Instant::now() > end {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let mut said = String::new();
        child.stdout.take()?.take(64).read_to_string(&mut said).ok()?;
        Some(said.trim() == SIGN)
    };
    run().unwrap_or(false)
}

/// What every Linux knows about itself.
pub fn machine() -> Server {
    let host = fs::read_to_string("/proc/sys/kernel/hostname")
        .unwrap_or_default()
        .trim()
        .to_owned();
    let (space, free) = unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        libc::statvfs(c"/".as_ptr(), &mut s);
        let gb = |blocks| (blocks as f64 * s.f_frsize as f64 / 1e9).round() as f32;
        (gb(s.f_blocks), gb(s.f_bavail))
    };
    Server {
        host,
        space,
        free,
        ..Default::default()
    }
}

/// Draws until the PC goes off. `ask` learns more about the server and may take a while.
/// A newer Orbis takes over by itself, unless `alone`.
pub fn run(still: bool, alone: bool, ask: impl Fn() -> Server + Send + 'static) -> Result<()> {
    let mut display = Display::open(None)?.unwrap();
    let mut keys = Keys::open()?;
    let mut ty = Type::new();
    let seed = fs::read("/proc/sys/kernel/random/boot_id").map_or(7, |b| {
        b.iter().fold(7u32, |a, b| a.wrapping_mul(31).wrapping_add(*b as u32))
    });
    let mut show = Show::new(still, seed & 0x7fff_ffff);
    show.learn(ask());
    let news = Arc::new(Mutex::new(None));
    let (told, own) = (news.clone(), newest());
    let heir = Arc::new(Mutex::new(None));
    let next = heir.clone();
    std::thread::spawn(move || {
        let (mut last, mut refused) = (None, None);
        loop {
            std::thread::sleep(Duration::from_secs(4));
            let now = ask();
            if last.as_ref() != Some(&now) {
                *told.lock().unwrap() = Some(now.clone());
                last = Some(now);
            }
            let other = newest().filter(|_| !alone);
            if other.is_some() && other != refused && (other != own || !is_me(other.as_deref())) {
                if other.as_deref().is_some_and(can_draw) {
                    *next.lock().unwrap() = other.clone();
                }
                refused = other;
            }
        }
    });

    let (mut px, mut seen, mut last) = (vec![], String::new(), Instant::now());
    let (mut looked, mut moving, mut quiet) = (None::<Instant>, true, Instant::now());
    let mut held: Option<(File, Instant)> = None;
    let (mut front, mut shown) = (true, Instant::now());
    loop {
        let key = keys.key();
        if key.is_some() || looked.is_none_or(|t| t.elapsed() > Duration::from_millis(250)) {
            looked = Some(Instant::now());
            let now = in_front();
            // Also repairs what a new graphics driver or a message left on the picture.
            if now
                && (!front || shown.elapsed() > Duration::from_secs(3))
                && !moving
                && px.len() == display.w * display.h
            {
                display.show(&px);
                shown = Instant::now();
            }
            front = now;
            if let Ok(Some(now)) = Display::open(Some(&display)) {
                display = now;
                moving = true;
            }
            if let Some(server) = news.lock().unwrap().take() {
                show.learn(server);
                moving = true;
            }
            let text = fs::read_to_string(STATE).unwrap_or_default();
            if text != seen {
                show.tell(State::read(&text));
                (seen, moving) = (text, true);
            }
            match key.filter(|_| front) {
                Some(b'w') if show.state.keep && held.is_none() => {
                    held = held_keyboard().map(|device| (device, Instant::now()))
                }
                Some(k) => moving |= show.key(k),
                _ => {}
            }
        }
        if held.is_some() {
            held = held.filter(|(device, _)| front && show.state.keep && in_front() && w_down(device));
            let k = held
                .as_ref()
                .map(|(_, since)| (since.elapsed().as_secs_f32() / WINDOWS_HOLD).min(1.));
            if show.hold(k) {
                fs::write(WISH, "")?;
            }
            moving = true;
        }
        let dt = last
            .elapsed()
            .as_secs_f32()
            .min(if moving && quiet.elapsed() > Duration::from_millis(80) {
                1. / 60.
            } else {
                0.05
            });
        last = Instant::now();
        if moving {
            moving = show.step(dt);
            let (w, h) = (display.w, display.h);
            px.resize(w * h, 0);
            show.draw(&mut Canvas::fit(&mut px, w, h, W, H, &mut ty));
            front = front && in_front();
            if front {
                display.show(&px);
                shown = Instant::now();
            }
            quiet = Instant::now();
        }
        if moving {
            let pace = if show.slow() { 1. / 30. } else { 1. / 60. };
            std::thread::sleep(Duration::from_secs_f64(pace).saturating_sub(last.elapsed()));
            continue;
        }
        if quiet.elapsed() > Duration::from_secs(5) && show.big() {
            show.rest();
            ty = Type::new();
        }
        if show.resting()
            && let Some(program) = heir.lock().unwrap().take()
        {
            drop(keys);
            let error = Command::new(program).args(["screen", "--still"]).exec();
            return Err(error);
        }
        keys.wait();
    }
}

fn is_me(path: Option<&Path>) -> bool {
    path.is_some() && fs::canonicalize("/proc/self/exe").ok().as_deref() == path
}
