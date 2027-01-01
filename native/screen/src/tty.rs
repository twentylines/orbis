//! The first text console of a PC, used as a picture.
use crate::{
    canvas::{Canvas, Type},
    server::{H, Server, Show, State, W, Wish},
};
use std::{
    fs::{self, File, OpenOptions},
    io::{Error, Read, Result, Write},
    os::{fd::AsRawFd, unix::fs::FileExt, unix::process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const STATE: &str = "/run/orbis-start/screen";
const WINDOWS: &str = "/run/orbis-start/windows";
const POWER: &str = "/run/orbis-start/power";
const FRONT: &str = "/sys/class/tty/tty0/active";
const NEWEST: &str = "/usr/local/bin/orbis";
pub const SIGN: &str = "orbis-screen 1";
pub const SIGN_MULTI: &str = "orbis-screen 2";
const FBIOGET_VSCREENINFO: libc::c_ulong = 0x4600;
const FBIOGET_FSCREENINFO: libc::c_ulong = 0x4602;
const FBIOPAN_DISPLAY: libc::c_ulong = 0x4606;
const EVIOCGKEY_8: libc::c_ulong = 0x80084518;
const NO_LETTERS: u64 = 1 << 1 | 1 << 29 | 1 << 42 | 1 << 54 | 1 << 56 | 1 << 58;
const HOLD: f32 = 3.;
const MAX_FB_BYTES: usize = 128 << 20;

fn in_front() -> bool {
    fs::read_to_string(FRONT).map_or(true, |t| t.trim() == "tty1")
}

fn down(device: &File) -> u64 {
    let mut keys = 0u64;
    let n = unsafe { libc::ioctl(device.as_raw_fd(), EVIOCGKEY_8 as _, &mut keys) };
    if n == 8 { keys & !NO_LETTERS } else { 0 }
}

fn held_key() -> Option<(File, u64)> {
    fs::read_dir("/dev/input")
        .ok()?
        .flatten()
        .filter(|e| e.file_name().as_encoded_bytes().starts_with(b"event"))
        .filter_map(|e| File::open(e.path()).ok())
        .find_map(|device| {
            let keys = down(&device);
            (keys.count_ones() == 1).then_some((device, keys))
        })
}

fn parse_fb_index(name: &str) -> Option<u32> {
    let suffix = name.strip_prefix("fb")?;
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    suffix.parse().ok()
}

fn fb_devices() -> Vec<(u32, PathBuf)> {
    let mut found: Vec<(u32, PathBuf)> = fs::read_dir("/dev")
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let idx = parse_fb_index(name.to_str()?)?;
            Some((idx, entry.path()))
        })
        .collect();
    found.sort_by_key(|(idx, _)| *idx);
    found
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PixelFormat {
    bits: u32,
    red: (u32, u32),
    green: (u32, u32),
    blue: (u32, u32),
}

impl PixelFormat {
    fn from_var(var: &[u32; 40]) -> Option<Self> {
        let bits = var[6];
        if !matches!(bits, 16 | 32) {
            return None;
        }
        let red = (var[8], var[9]);
        let green = (var[11], var[12]);
        let blue = (var[14], var[15]);
        if [red, green, blue]
            .into_iter()
            .any(|(off, len)| len == 0 || off.checked_add(len).is_none_or(|end| end > bits))
        {
            return None;
        }
        Some(Self { bits, red, green, blue })
    }

    fn bytes_per_pixel(self) -> usize {
        (self.bits / 8) as usize
    }

    fn is_xrgb8888(self) -> bool {
        self.bits == 32 && self.red == (16, 8) && self.green == (8, 8) && self.blue == (0, 8)
    }

    fn scale_channel(v: u32, len: u32) -> u32 {
        if len == 8 {
            v
        } else if len < 8 {
            v >> (8 - len)
        } else {
            let extra = (len - 8).min(8);
            (v << extra) | (v >> (8 - extra))
        }
    }

    fn pack_row(self, src: &[u32], dst: &mut [u8]) {
        if self.is_xrgb8888() {
            for (&pixel, out) in src.iter().zip(dst.as_chunks_mut::<4>().0) {
                *out = pixel.to_ne_bytes();
            }
            return;
        }
        let bpp = self.bytes_per_pixel();
        for (&pixel, out) in src.iter().zip(dst.chunks_exact_mut(bpp)) {
            let r = Self::scale_channel((pixel >> 16) & 0xff, self.red.1) << self.red.0;
            let g = Self::scale_channel((pixel >> 8) & 0xff, self.green.1) << self.green.0;
            let b = Self::scale_channel(pixel & 0xff, self.blue.1) << self.blue.0;
            let packed = r | g | b;
            if bpp == 4 {
                out.copy_from_slice(&packed.to_ne_bytes());
            } else {
                out.copy_from_slice(&(packed as u16).to_ne_bytes());
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct DisplayMeta {
    id: u32,
    w: usize,
    h: usize,
    line: usize,
    fmt: PixelFormat,
    fix: [u8; 80],
}

struct Display {
    meta: DisplayMeta,
    file: File,
    var: [u32; 40],
    at: Option<*mut u8>,
    size: usize,
    buf: Vec<u8>,
}

impl Display {
    fn inspect(id: u32, path: &Path) -> Option<(File, DisplayMeta, [u32; 40])> {
        let file = OpenOptions::new().read(true).write(true).open(path).ok()?;
        let (mut var, mut fix) = ([0u32; 40], [0u8; 80]);
        unsafe {
            if libc::ioctl(file.as_raw_fd(), FBIOGET_VSCREENINFO as _, var.as_mut_ptr()) < 0
                || libc::ioctl(file.as_raw_fd(), FBIOGET_FSCREENINFO as _, fix.as_mut_ptr()) < 0
            {
                return None;
            }
        }
        let fmt = PixelFormat::from_var(&var)?;
        let (w, h) = (var[0] as usize, var[1] as usize);
        let line = u32::from_ne_bytes(fix[48..52].try_into().unwrap()) as usize;
        let memory = u32::from_ne_bytes(fix[24..28].try_into().unwrap()) as usize;
        let row_bytes = w.checked_mul(fmt.bytes_per_pixel())?;
        let size = line.checked_mul(h)?;
        if w < 320 || h == 0 || line < row_bytes || size == 0 || size > MAX_FB_BYTES || (memory > 0 && size > memory) {
            return None;
        }
        var[4] = 0;
        var[5] = 0;
        let meta = DisplayMeta {
            id,
            w,
            h,
            line,
            fmt,
            fix,
        };
        Some((file, meta, var))
    }

    fn from_parts(file: File, meta: DisplayMeta, var: [u32; 40]) -> Self {
        let size = meta.line * meta.h;
        let at = unsafe {
            let ptr = libc::mmap(
                std::ptr::null_mut(),
                size,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                file.as_raw_fd(),
                0,
            );
            (ptr != libc::MAP_FAILED).then_some(ptr.cast())
        };
        Self {
            meta,
            file,
            var,
            at,
            size,
            buf: vec![0; size],
        }
    }

    fn show(&mut self, px: &[u32]) {
        let row_bytes = self.meta.w * self.meta.fmt.bytes_per_pixel();
        for (y, row) in px.chunks_exact(self.meta.w).enumerate() {
            let start = y * self.meta.line;
            self.meta.fmt.pack_row(row, &mut self.buf[start..start + row_bytes]);
        }
        if self.file.write_all_at(&self.buf, 0).is_err()
            && let Some(at) = self.at
        {
            unsafe { std::ptr::copy_nonoverlapping(self.buf.as_ptr(), at, self.size) };
        }
        unsafe {
            libc::ioctl(self.file.as_raw_fd(), FBIOPAN_DISPLAY as _, self.var.as_ptr());
        }
    }
}

impl Drop for Display {
    fn drop(&mut self) {
        if let Some(at) = self.at {
            unsafe { libc::munmap(at.cast(), self.size) };
        }
    }
}

struct Displays {
    items: Vec<Display>,
}

impl Displays {
    fn open(prev: Option<&Self>) -> Result<Option<Self>> {
        let inspected: Vec<_> = fb_devices()
            .into_iter()
            .filter_map(|(id, path)| Display::inspect(id, &path))
            .collect();
        if inspected.is_empty() {
            return Err(Error::other("no usable framebuffer found"));
        }
        if let Some(old) = prev
            && old.items.len() == inspected.len()
            && old.items.iter().zip(&inspected).all(|(a, (_, b, _))| a.meta == *b)
        {
            return Ok(None);
        }
        let items = inspected
            .into_iter()
            .map(|(file, meta, var)| Display::from_parts(file, meta, var))
            .collect();
        Ok(Some(Self { items }))
    }

    fn open_wait(timeout: Duration) -> Result<Self> {
        let deadline = Instant::now() + timeout;
        loop {
            match Self::open(None) {
                Ok(Some(displays)) => return Ok(displays),
                Ok(None) => unreachable!(),
                Err(err) if Instant::now() >= deadline => return Err(err),
                Err(_) => std::thread::sleep(Duration::from_millis(100)),
            }
        }
    }

    fn render(&mut self, show: &mut Show, ty: &mut Type, frames: &mut Vec<((usize, usize), Vec<u32>)>, draw_out: bool) {
        let mut dims: Vec<(usize, usize)> = Vec::new();
        for d in &self.items {
            let dim = (d.meta.w, d.meta.h);
            if !dims.contains(&dim) {
                dims.push(dim);
            }
        }
        frames.retain(|(dim, _)| dims.contains(dim));
        for &(w, h) in &dims {
            if !frames.iter().any(|(dim, _)| *dim == (w, h)) {
                frames.push(((w, h), Vec::new()));
            }
        }
        for ((w, h), px) in frames.iter_mut() {
            px.resize(*w * *h, 0);
            show.draw(&mut Canvas::fit(px, *w, *h, W, H, ty));
        }
        if draw_out {
            self.repaint(frames);
        }
    }

    fn repaint(&mut self, frames: &[((usize, usize), Vec<u32>)]) {
        for d in &mut self.items {
            if let Some((_, px)) = frames.iter().find(|(dim, _)| *dim == (d.meta.w, d.meta.h))
                && px.len() == d.meta.w * d.meta.h
            {
                d.show(px);
            }
        }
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
        let _ = (&self.tty).write_all(b"\x1b[?25h");
        unsafe { libc::tcsetattr(self.tty.as_raw_fd(), libc::TCSANOW, &self.before) };
    }
}

fn newest() -> Option<PathBuf> {
    fs::canonicalize(NEWEST).ok()
}

fn can_draw(program: &Path) -> bool {
    let run = || {
        let mut child = Command::new(program)
            .args(["screen", "--check", "--multi"])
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
        Some(said.trim() == SIGN_MULTI)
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

pub fn run(still: bool, alone: bool, mut ask: impl FnMut() -> Server + Send + 'static) -> Result<()> {
    let mut displays = Displays::open_wait(Duration::from_secs(3))?;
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

    let (mut frames, mut seen, mut last) = (Vec::new(), String::new(), Instant::now());
    let (mut looked, mut moving, mut quiet) = (None::<Instant>, true, Instant::now());
    let mut held: Option<(Wish, (File, u64), Instant)> = None;
    let (mut front, mut shown) = (true, Instant::now());
    loop {
        let key = keys.key();
        if key.is_some() || looked.is_none_or(|t| t.elapsed() > Duration::from_millis(250)) {
            looked = Some(Instant::now());
            let now = in_front();
            if now && (!front || shown.elapsed() > Duration::from_secs(3)) && !moving && !frames.is_empty() {
                displays.repaint(&frames);
                shown = Instant::now();
            }
            front = now;
            if let Ok(Some(now)) = Displays::open(Some(&displays)) {
                displays = now;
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
                Some(k @ (b'w' | b's' | b'r')) => {
                    let wish = match k {
                        b'w' => Wish::Windows,
                        b's' => Wish::Off,
                        _ => Wish::Restart,
                    };
                    if held.is_none() && (wish != Wish::Windows || show.state.keep) {
                        held = held_key().map(|key| (wish, key, Instant::now()));
                    }
                }
                Some(k) => moving |= show.key(k),
                _ => {}
            }
        }
        if let Some((wish, (device, key), since)) = &held {
            let wish = *wish;
            let stays = front && in_front() && down(device) & key != 0 && (wish != Wish::Windows || show.state.keep);
            let k = stays.then(|| (since.elapsed().as_secs_f32() / HOLD).min(1.));
            if show.hold(wish, k) {
                match wish {
                    Wish::Windows => fs::write(WINDOWS, "")?,
                    Wish::Off => fs::write(POWER, "poweroff")?,
                    Wish::Restart => fs::write(POWER, "reboot")?,
                }
            }
            if !stays {
                held = None;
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
            front = front && in_front();
            displays.render(&mut show, &mut ty, &mut frames, front);
            if front {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fb_index_parsing_accepts_only_numeric_suffixes() {
        assert_eq!(parse_fb_index("fb0"), Some(0));
        assert_eq!(parse_fb_index("fb12"), Some(12));
        assert_eq!(parse_fb_index("fb"), None);
        assert_eq!(parse_fb_index("fb0a"), None);
        assert_eq!(parse_fb_index("tty1"), None);
    }

    #[test]
    fn pixel_format_packs_xrgb_xbgr_10bit_and_rgb565() {
        let src = [0x00ff_8040u32];

        let mut xrgb = [0u32; 40];
        xrgb[6] = 32;
        (xrgb[8], xrgb[9]) = (16, 8);
        (xrgb[11], xrgb[12]) = (8, 8);
        (xrgb[14], xrgb[15]) = (0, 8);
        let mut out = [0u8; 4];
        PixelFormat::from_var(&xrgb).unwrap().pack_row(&src, &mut out);
        assert_eq!(u32::from_ne_bytes(out), 0x00ff_8040);

        let mut xbgr = xrgb;
        (xbgr[8], xbgr[9]) = (0, 8);
        (xbgr[14], xbgr[15]) = (16, 8);
        PixelFormat::from_var(&xbgr).unwrap().pack_row(&src, &mut out);
        assert_eq!(u32::from_ne_bytes(out), 0x0040_80ff);

        let mut rgb10 = [0u32; 40];
        rgb10[6] = 32;
        (rgb10[8], rgb10[9]) = (20, 10);
        (rgb10[11], rgb10[12]) = (10, 10);
        (rgb10[14], rgb10[15]) = (0, 10);
        PixelFormat::from_var(&rgb10)
            .unwrap()
            .pack_row(&[0x00ff_0000], &mut out);
        assert_eq!(u32::from_ne_bytes(out), 0x3ff << 20);

        let mut rgb565 = [0u32; 40];
        rgb565[6] = 16;
        (rgb565[8], rgb565[9]) = (11, 5);
        (rgb565[11], rgb565[12]) = (5, 6);
        (rgb565[14], rgb565[15]) = (0, 5);
        let mut out16 = [0u8; 2];
        PixelFormat::from_var(&rgb565)
            .unwrap()
            .pack_row(&[0x00ff_0000], &mut out16);
        assert_eq!(u16::from_ne_bytes(out16), 0xf800);
    }
}
