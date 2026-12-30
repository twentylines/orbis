//! The screen of a server that shows its own address. Where it draws and which keys it hears is decided in `tty`.
use crate::{
    canvas::{Canvas, Face, Rect, Rgb, face, hex, over, rect},
    dots::{Dots, GAIN, SIDE, Sign},
    galaxy::{Galaxy, Tones},
    look::{Look, PALE, Wall},
    motion::{Rng, Spring, ease, lerp, smooth, swoop, trail, unit},
    parts,
    words::{Tint, Words, block},
};
use std::f32::consts::TAU;

pub const W: f32 = 1200.;
pub const H: f32 = 760.;
const LEFT: f32 = 64.;
const TOP: f32 = 178.;
const WIDE: f32 = 1072.;
const TALL: f32 = 404.;
const GAP: f32 = 12.;
const CODE: f32 = 288.;
const KEEP: f32 = 158.;
const RADIUS: f32 = 28.;
/// The keys below the cards, and the space around everything in them.
const CAP: f32 = 32.;
const INSET: f32 = 12.;
const EYE: (f32, f32) = (W * 0.36, TOP + TALL / 2.);
const MIDDLE: (f32, f32) = (600., 380.);
const MARK: (f32, f32) = (78., 111.);

const BIG: Face = face(46., 660, -0.03);
const ADDRESS: Face = face(92., 660, -0.045);
const CARD: Face = face(24., 650, -0.025);
const NAME: Face = face(20., 720, -0.01);
const STAGE: Face = face(24., 660, -0.02);
const SMALL: Face = face(17., 600, 0.);
const TERM: Face = face(15., 600, 0.);
const FACT: Face = face(22., 670, -0.02);
const LETTER: Face = face(15., 680, 0.);
const KEY: Face = face(27., 700, 0.);

const LAND: f32 = 1.02;
const LANDED: f32 = 2.6;
/// The whole picture goes dark this long after Windows was chosen.
const DARK: f32 = 2.1;
/// A PC that has not restarted by then shows its address again.
const GIVE_UP: f32 = 30.;
/// Shutting down waits for every app to close.
const LONG: f32 = 120.;

/// What the start of the PC says. Every version of it writes the same `key=value` lines.
#[derive(Clone, Default, Debug, PartialEq)]
pub struct State {
    pub stage: String,
    pub about: String,
    pub ready: bool,
    pub address: String,
    pub user: String,
    pub ssh: bool,
    pub note: String,
    pub keep: bool,
    /// What the first setup asks for.
    pub code: String,
}

impl State {
    pub fn read(text: &str) -> Self {
        let get = |key: &str| {
            text.lines()
                .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
                .unwrap_or("")
                .to_owned()
        };
        Self {
            stage: get("stage"),
            about: get("about"),
            ready: get("ready") == "1",
            address: get("address"),
            user: get("user"),
            ssh: get("ssh") == "on",
            note: get("note"),
            keep: get("windows") == "keep",
            code: get("code"),
        }
    }
}

#[derive(Clone, Default, Debug, PartialEq)]
pub enum Status {
    #[default]
    Unknown,
    Good(String),
    /// What is updated, and how far it is from 0 to 1.
    Updating(String, Option<f32>),
    /// What is wrong, and where.
    Wrong(String, String),
}

/// What a held key asks for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Wish {
    Windows,
    Off,
    Restart,
}

/// What Orbis itself knows about the server.
#[derive(Clone, Default, Debug, PartialEq)]
pub struct Server {
    /// The name it got when somebody set it up.
    pub name: Option<String>,
    pub status: Status,
    pub look: Option<String>,
    /// SSH can be turned on in its settings.
    pub switch: bool,
    pub host: String,
    pub space: f32,
    pub free: f32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scene {
    Wake,
    Land,
    Rest,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Page {
    Main,
    Router,
    Options,
    Phone,
}

/// A line that fades when it changes. Unlike `Words` it can be centred or end at the right.
#[derive(Default)]
struct Line {
    now: String,
    old: String,
    t: f32,
}

impl Line {
    fn set(&mut self, text: &str) {
        if self.now != text {
            self.old = std::mem::replace(&mut self.now, text.into());
            self.t = 0.;
        }
    }

    fn step(&mut self, dt: f32) -> bool {
        self.t += dt;
        self.t < 0.6
    }

    fn draw(&self, c: &mut Canvas, x: f32, base: f32, share: f32, f: Face, col: Rgb) {
        let (out, new) = (1. - ease(self.t / 0.16), ease((self.t - 0.12) / 0.4));
        for (text, a, down) in [(&self.old, out, 0.), (&self.now, new, 10. * (1. - new))] {
            if a > 0.003 && !text.is_empty() {
                let w = c.width(text, f);
                c.text(text, x - w * share, base + down, f, col, a);
            }
        }
    }
}

pub struct Show {
    look: Look,
    next: Option<usize>,
    wall: Wall,
    floor: (f32, Vec<u32>),
    sheet: Vec<u32>,
    before: Vec<u32>,
    fade: f32,
    galaxy: Galaxy,
    pub state: State,
    pub server: Server,
    pub scene: Scene,
    pub page: Page,
    t: f32,
    age: f32,
    lit: f32,
    cards: f32,
    spin: f32,
    stage: Line,
    about: Line,
    note: Line,
    top: Words,
    under: Words,
    address: Words,
    hold_says: Words,
    has: Words,
    dots: Dots,
    /// How far each page is there.
    pages: [Spring; 4],
    code: Option<qrcodegen::QrCode>,
    /// How much of the card of Windows, and of the one with the dots, has opened.
    pull: Spring,
    wide: Spring,
    wish: Wish,
    /// How long its key is down, from 0 to 1.
    pub held: Option<f32>,
    full: f32,
    pub gone: Option<f32>,
    back: f32,
    pressed: Spring,
}

impl Show {
    pub fn new(still: bool, seed: u32) -> Self {
        let mut show = Self {
            look: Look::new((Rng(seed.max(1)).f() * Look::count() as f32) as usize, false),
            next: None,
            wall: Wall::default(),
            floor: (-1., vec![]),
            sheet: vec![],
            before: vec![],
            fade: 1.,
            galaxy: Galaxy::new(),
            state: State::default(),
            server: Server::default(),
            scene: Scene::Wake,
            page: Page::Main,
            t: 0.,
            age: 0.,
            lit: 0.,
            cards: 0.,
            spin: 0.,
            stage: Line::default(),
            about: Line::default(),
            note: Line::default(),
            top: Words::default(),
            under: Words::default(),
            address: Words::default(),
            hold_says: Words::now("Hold W\nto start\nWindows"),
            has: Words::default(),
            dots: Dots::new(still),
            pages: [1., 0., 0., 0.].map(|x| Spring::new(x, 150., 22.)),
            code: None,
            pull: Spring::new(0., 120., 13.),
            wide: Spring::new(0., 120., 13.),
            wish: Wish::Windows,
            held: None,
            full: 0.,
            gone: None,
            back: 0.,
            pressed: Spring::new(0., 900., 46.),
        };
        if still {
            (show.scene, show.t, show.lit, show.cards) = (Scene::Rest, 9., 1., 1.);
        }
        show
    }

    pub fn tell(&mut self, state: State) {
        if self.gone.is_some() && !state.note.is_empty() && state.note != self.state.note {
            self.stay();
        }
        if state.address != self.state.address && self.page != Page::Options || !state.ready {
            self.page = Page::Main;
        }
        if self.code.is_none() || state.address != self.state.address {
            self.code =
                qrcodegen::QrCode::encode_text(&format!("http://{}", state.address), qrcodegen::QrCodeEcc::Medium).ok();
        }
        self.state = state;
        if self.scene != Scene::Wake && !self.state.ready {
            self.go(Scene::Wake);
        }
        self.words();
    }

    pub fn learn(&mut self, server: Server) {
        if let Some(at) = server.look.as_deref().and_then(Look::find)
            && at != self.look.at
        {
            if self.age == 0. {
                self.look = Look::new(at, false)
            } else {
                self.next = Some(at)
            }
        }
        let still = self.scene == Scene::Rest && self.age == 0.;
        self.server = server;
        self.words();
        if still {
            self.dots.show(self.sign(), true);
        }
    }

    fn go(&mut self, to: Scene) {
        (self.scene, self.t) = (to, 0.);
        if to != Scene::Wake {
            self.cards = 1.;
        }
        if to == Scene::Land {
            self.dots.begin(1.25);
        }
    }

    /// Windows does not start after all.
    fn stay(&mut self) {
        (self.back, self.gone, self.held) = (self.gone.map_or(0., |g| self.grown(g)), None, None);
        self.words();
    }

    fn solo(&self) -> bool {
        !self.state.keep
    }

    pub fn key(&mut self, key: u8) -> bool {
        if self.gone.is_some() || self.scene == Scene::Wake {
            return false;
        }
        self.page = match (key, self.page) {
            (27, _) => Page::Main,
            (b'k', Page::Main) if self.fixable() => Page::Router,
            (b'h', Page::Main) => Page::Options,
            (b'p', Page::Main) if self.code.is_some() => Page::Phone,
            (b'k', Page::Router) | (b'h', Page::Options) | (b'p', Page::Phone) => Page::Main,
            _ => return false,
        };
        self.words();
        true
    }

    fn fixable(&self) -> bool {
        self.state.address.parse::<std::net::Ipv4Addr>().is_ok()
    }

    /// `held` is there while the key for `wish` is down, with how much of the time has passed. Returns whether it shall
    /// happen.
    pub fn hold(&mut self, wish: Wish, held: Option<f32>) -> bool {
        let refused = match wish {
            Wish::Windows => self.solo(),
            _ => self.scene == Scene::Wake,
        };
        if self.gone.is_some() || held.is_some() && refused {
            return false;
        }
        if held.is_some() {
            self.wish = wish;
        }
        if self.held.is_some() != held.is_some() {
            self.held = held;
            if held.is_some() {
                self.page = Page::Main;
            }
            self.words();
        }
        self.held = held;
        let Some(k) = held else { return false };
        self.full = k;
        if k < 1. {
            return false;
        }
        self.gone = Some(0.);
        self.words();
        true
    }

    pub fn holding(&self) -> bool {
        self.held.is_some() || self.gone.is_some()
    }

    /// What the dots show now.
    fn sign(&self) -> Sign {
        match (self.wish, &self.server.status) {
            (Wish::Off, _) if self.holding() => Sign::Off(self.full),
            (Wish::Restart, _) if self.holding() => Sign::Restart(self.full),
            _ if self.state.code.len() == 4 => Sign::Code(self.state.code.clone()),
            (_, Status::Good(_)) => Sign::Good,
            (_, Status::Wrong(..)) => Sign::Wrong,
            (_, Status::Updating(_, k)) => Sign::Updating(*k),
            _ => Sign::Space(1. - self.server.free / self.server.space.max(1.)),
        }
    }

    fn words(&mut self) {
        let s = &self.state;
        let windows = self.wish == Wish::Windows;
        let says = match (windows && self.gone.is_some(), windows && self.held.is_some()) {
            (true, _) => "Starting *Windows*",
            (_, true) => "Keep holding\nto start *Windows*",
            _ => "Hold W\nto start\nWindows",
        };
        self.hold_says.say(says);
        if self.scene == Scene::Wake && self.state.keep && self.holding() {
            self.stage.set(&says.replace('\n', " ").replace('*', ""));
            self.about.set("");
        } else if !s.ready {
            self.stage.set(&s.stage);
            self.about.set(&s.about);
        }
        self.note.set(&s.note);
        match self.page {
            Page::Main | Page::Phone => match &self.server.name {
                Some(name) => {
                    self.top.say(format!("{name} is at"));
                    self.under.say("");
                }
                None => {
                    self.top.say("Open");
                    self.under.say("on another device");
                }
            },
            Page::Router => {
                self.top.say("To keep");
                self.under.say("reserve it in your router");
            }
            Page::Options => {}
        }
        let does = if self.wish == Wish::Off {
            ("shut\u{a0}down", "Shutting down")
        } else {
            ("restart", "Restarting")
        };
        self.has.say(match (&self.server.status, self.page) {
            _ if !windows && self.gone.is_some() => format!("*{}*", does.1),
            _ if !windows && self.held.is_some() => format!("Keep holding\nto *{}*", does.0),
            (_, Page::Phone) => "Scan with\nyour phone".into(),
            _ if s.code.len() == 4 => "Type this code\nin the browser".into(),
            (Status::Good(more), _) => format!("*All good*\n{more}"),
            (Status::Wrong(what, place), _) => format!("*{what}*\n{place}"),
            (Status::Updating(what, _), _) => format!("*Updating*\n{what}"),
            _ => format!("*{}\u{a0}GB*\nfree", self.server.free.round()),
        });
        if s.ready {
            self.address.set("address", format!("*{}*", s.address));
        }
        for (i, page) in self.pages.iter_mut().enumerate() {
            page.to = (i == self.page as usize) as u8 as f32;
        }
    }

    fn facts(&self) -> [(&'static str, String); 3] {
        [
            ("PC name", self.server.host.clone()),
            ("Linux user", self.state.user.clone()),
            ("Space", format!("{}\u{a0}GB", self.server.space.round())),
        ]
    }

    pub fn step(&mut self, dt: f32) -> bool {
        self.age += dt;
        self.t += dt;
        let mut busy = self.fade < 1.;
        if let Some(at) = self.next.take() {
            self.look = Look::new(at, false);
            (self.fade, busy) = (0., true);
        } else if self.fade < 1. {
            self.fade = (self.fade + dt / 0.6).min(1.);
            if self.fade >= 1. {
                self.before = vec![];
            }
        }
        for line in [&mut self.stage, &mut self.about, &mut self.note] {
            busy |= line.step(dt);
        }
        for words in [
            &mut self.top,
            &mut self.under,
            &mut self.address,
            &mut self.hold_says,
            &mut self.has,
        ] {
            words.step(dt);
            busy |= words.moving();
        }
        if self.scene != Scene::Wake {
            self.dots.show(self.sign(), false);
            self.dots.over = self.gone.filter(|_| self.wish != Wish::Windows);
            busy |= self.dots.step(dt);
        }
        let turn = TAU / 3.;
        match self.scene {
            Scene::Wake => {
                let failed = self.failed();
                self.lit = lerp(self.lit, 0.35, 1. - (-dt * 3.).exp());
                self.cards = (self.cards - dt / 0.35).max(0.);
                let settling = self.state.ready || failed;
                self.spin = lerp(
                    self.spin,
                    if self.t > 4. && !settling { 0.16 } else { 0. },
                    1. - (-dt * 1.5).exp(),
                );
                let rest = self.galaxy.turn.rem_euclid(turn);
                self.galaxy.turn += self.spin * dt;
                if settling && rest > 0.003 {
                    self.galaxy.turn += (turn - rest) * (1. - (-dt * 3.).exp());
                }
                if self.state.ready && self.t > 2.9 && (rest < 0.03 || turn - rest < 0.03) {
                    self.galaxy.turn = 0.;
                    self.go(Scene::Land);
                }
                busy = true;
            }
            Scene::Land => {
                self.lit = lerp(self.lit, 1., 1. - (-dt * 4.).exp());
                if self.t > LANDED {
                    self.go(Scene::Rest);
                    (self.lit, self.sheet) = (1., vec![]);
                }
                busy = true;
            }
            Scene::Rest => {}
        }
        for s in self
            .pages
            .iter_mut()
            .chain([&mut self.pull, &mut self.wide, &mut self.pressed])
        {
            for _ in 0..4 {
                s.step(dt / 4.);
            }
            if s.resting() { s.snap() } else { busy = true }
        }
        let windows = self.wish == Wish::Windows;
        self.pressed.to = self.holding() as u8 as f32;
        if self.held.is_none() && self.gone.is_none() {
            self.full = (self.full - dt * 3.).max(0.);
        }
        let open = match (self.gone, self.held) {
            _ if self.scene == Scene::Wake => 0.,
            (Some(_), _) => 1.,
            (_, Some(k)) => 0.24 + 0.76 * k.powf(1.4),
            _ => 0.,
        };
        (self.pull.to, self.wide.to) = if windows { (open, 0.) } else { (0., open) };
        if let Some(t) = &mut self.gone {
            *t += dt;
            let over = *t > if self.wish == Wish::Off { LONG } else { GIVE_UP };
            busy |= *t < DARK + 0.3 || over;
            if over {
                self.stay();
            }
        }
        if self.back > 0. {
            self.back = (self.back - dt / 0.6).max(0.);
            busy = true;
        }
        busy || self.held.is_some()
            || self.full > 0.
            || self.pull.x != self.pull.to
            || self.wide.x != self.wide.to
            || self.pressed.x != self.pressed.to
    }

    pub fn slow(&self) -> bool {
        self.scene == Scene::Wake && self.t > 6. && !self.state.ready && !self.holding()
    }

    fn failed(&self) -> bool {
        !self.state.ready && (self.state.stage.contains("couldn") || self.state.stage.starts_with("No "))
    }

    /// Nothing moves for a long time now, so the pictures behind the cards can go.
    pub fn rest(&mut self) {
        (self.wall, self.floor, self.sheet, self.before) = (Wall::default(), (-1., vec![]), vec![], vec![]);
    }

    pub fn big(&self) -> bool {
        !self.wall.bare.is_empty()
    }

    pub fn resting(&self) -> bool {
        self.scene == Scene::Rest && !self.holding()
    }

    fn grown(&self, t: f32) -> f32 {
        smooth((t - 0.25) / 0.85)
    }

    pub fn draw(&mut self, c: &mut Canvas) {
        if self.fade == 0. {
            self.before.clear();
            self.before.extend_from_slice(c.px);
        }
        self.wall.ready(&self.look, c.w, c.h);
        self.draw_floor(c);
        let away = self.gone.map_or(self.back, |t| smooth((t - 0.1) / 0.7));
        if self.scene == Scene::Wake || self.scene == Scene::Land && self.t < LAND + 0.32 {
            self.draw_galaxy(c);
        }
        if self.cards > 0. {
            let a = self.cards;
            c.faded(a, |c| self.draw_cards(c, away));
            c.faded(a, |c| self.draw_header(c, away));
        }
        if self.scene == Scene::Wake && self.state.keep {
            self.draw_early_hold(c);
        }
        if self.fade < 1. && self.before.len() == c.px.len() {
            let k = 1. - ease(self.fade);
            for (px, old) in c.px.iter_mut().zip(&self.before) {
                over(px, hex(*old), k);
            }
        }
    }

    fn draw_floor(&mut self, c: &mut Canvas) {
        let lit = (self.lit * 200.).round() / 200.;
        if lit >= 0.995 {
            c.px.copy_from_slice(&self.wall.bare);
            self.floor = (-1., vec![]);
            return;
        }
        if self.floor.0 != lit || self.floor.1.len() != c.px.len() {
            let k = (lit * 256.) as u32;
            self.floor.1.clear();
            self.floor.1.extend(
                self.wall
                    .bare
                    .iter()
                    .map(|p| ((((p & 0xff00ff) * k) >> 8) & 0xff00ff) | ((((p & 0xff00) * k) >> 8) & 0xff00)),
            );
            self.floor.0 = lit;
        }
        c.px.copy_from_slice(&self.floor.1);
    }

    fn draw_galaxy(&self, c: &mut Canvas) {
        let look = &self.look;
        let tones = Tones::new(look.vivid, look.accent, true);
        let dim = if self.failed() {
            1. - 0.6 * ease(self.stage.t / 0.8)
        } else {
            1.
        };
        let wake = if self.scene == Scene::Land {
            1.
        } else {
            smooth((self.t - 0.1) / 2.6)
        };
        let (mut seen, mut glow, mut at, mut fly) = (smooth(self.t / 0.5) * dim, wake * dim, MIDDLE, None);
        if self.scene == Scene::Land {
            let e = smooth(self.t / LAND);
            let ((dx, dy), bend) = (
                (MARK.0 - at.0, MARK.1 - at.1),
                -0.085 * (std::f32::consts::PI * e).sin(),
            );
            seen = 1. - smooth((self.t - LAND) / 0.3);
            glow = seen * (1. - 0.8 * e);
            fly = Some((self.t, MARK, 14.9));
            at = (at.0 + dx * e - dy * bend, at.1 + dy * e + dx * bend);
        }
        let r = lerp(168., 14.9, fly.map_or(0., |f| smooth(f.0 / LAND)));
        c.glow(at.0, at.1, r * 1.5, look.vivid, 0.36 * glow);
        self.galaxy.draw(c, &tones, MIDDLE, 168., wake, fly, seen, self.age);
        let k = if self.scene == Scene::Land {
            1. - ease(self.t / 0.42)
        } else {
            ease((self.t - 0.2) / 0.5)
        };
        c.faded(k, |c| {
            self.stage.draw(c, MIDDLE.0, STAGE.base(602., 32.), 0.5, STAGE, PALE);
            self.about
                .draw(c, MIDDLE.0, SMALL.base(640., 26.), 0.5, SMALL, self.look.muted.0);
        });
    }

    fn draw_early_hold(&self, c: &mut Canvas) {
        let k = self.pressed.x.clamp(0., 1.);
        if k <= 0. {
            return;
        }
        let size = 44. * lerp(0.6, 1., k);
        c.faded(k, |c| {
            parts::windows(
                c,
                MIDDLE.0 - size / 2.,
                662. + (44. - size) / 2.,
                size,
                Some(self.panes()),
                1.,
            )
        });
        if let Some(t) = self.gone {
            c.faded(smooth((t - 0.8) / 0.8), |c| shade(c));
        }
    }

    fn panes(&self) -> [f32; 4] {
        [0., 1., 2., 3.].map(|i| {
            let t = unit((self.full * 4.32 - i) / 0.9);
            if t <= 0. {
                0.
            } else {
                1. - (-6. * t).exp() * (8. * t).cos()
            }
        })
    }

    fn draw_header(&self, c: &mut Canvas, away: f32) {
        let landing = self.scene == Scene::Land;
        let k = if landing { ease((self.t - 1.08) / 0.27) } else { 1. };
        c.zoomed(1300. / (1300. + 260. * away), 110., MARK.1, |c| {
            c.faded(1. - 0.7 * away, |c| {
                parts::logo(c, MARK.0, MARK.1, 34., self.look.accent, k);
                let n = if landing { ease((self.t - 1.08) / 0.4) } else { 1. };
                c.text("Orbis", 107. - 16. * (1. - n), NAME.base(94., 34.), NAME, PALE, n);
            })
        });
        let shown = (if landing { ease((self.t - 1.5) / 0.4) } else { 1. }) * (1. - away);
        c.faded(shown, |c| {
            self.note.draw(c, LEFT + WIDE, SMALL.base(94., 34.), 1., SMALL, PALE);
            self.draw_hints(c);
        });
    }

    fn draw_hints(&self, c: &mut Canvas) {
        let (back, main) = swap(self.pages[0].x);
        let lit = |page: Page| unit(self.pages[page as usize].x * 3.);
        c.faded(main, |c| {
            let mut x = LEFT;
            if self.fixable() {
                x += self.hint(c, x, "K", "Keep this address", lit(Page::Router)) + GAP;
            }
            if self.code.is_some() {
                x += self.hint(c, x, "P", "Open on a phone", lit(Page::Phone)) + GAP;
            }
            self.hint(c, x, "H", "Options", lit(Page::Options));
            let mut end = LEFT + WIDE;
            for (key, text, wish) in [
                ("R", "Hold to restart", Wish::Restart),
                ("S", "Hold to shut down", Wish::Off),
            ] {
                let down = if self.wish == wish { self.pressed.x } else { 0. };
                end -= c.width(text, SMALL) + CAP + 3. * INSET;
                self.hint(c, end, key, text, down);
                end -= GAP;
            }
        });
        c.faded(back, |c| _ = self.hint(c, LEFT, "Esc", "Back", 0.));
    }

    /// A key and what it does, on the same glass as the cards. Returns how wide it is.
    fn hint(&self, c: &mut Canvas, x: f32, key: &str, text: &str, down: f32) -> f32 {
        let cap = cap_width(c, key);
        let r = rect(
            x,
            TOP + TALL + GAP,
            cap + c.width(text, SMALL) + 3. * INSET,
            CAP + 2. * INSET,
        );
        parts::card(c, &self.wall, &self.look, r, 20., None, |c| {
            let y = r.y + INSET;
            self.cap(c, x + INSET, y, key, down);
            c.text(text, x + cap + 2. * INSET, SMALL.base(y, CAP), SMALL, self.look.ink, 1.);
        });
        r.w
    }

    fn cap(&self, c: &mut Canvas, x: f32, y: f32, key: &str, down: f32) -> f32 {
        let w = cap_width(c, key);
        parts::key(c, rect(x, y, w, CAP), key, LETTER, &self.look, down);
        x + w
    }

    fn draw_cards(&mut self, c: &mut Canvas, away: f32) {
        let (e, g) = (self.pull.x, self.wide.x);
        let (keep, code) = if self.solo() {
            (0., CODE + GAIN * g)
        } else {
            (KEEP + 470. * e, CODE - 130. * e + GAIN * g)
        };
        let gaps = if self.solo() { GAP } else { 2. * GAP };
        let main = WIDE - gaps - keep - code;
        let scale = if self.solo() { 1. } else { (main - 54.) / (602. - 54.) };
        let calm = 1. - unit(e.max(g) / 0.22);
        let rects = [
            rect(LEFT, TOP, main, TALL),
            rect(LEFT + main + GAP, TOP, code, TALL),
            rect(LEFT + WIDE - keep, TOP, keep, TALL),
        ];
        let mut sheet = std::mem::take(&mut self.sheet);
        // The card that grows lies over the others.
        for i in if self.wish == Wish::Windows {
            [0, 1, 2]
        } else {
            [0, 2, 1]
        } {
            let r = rects[i];
            if r.w < 1. {
                continue;
            }
            let late = i as f32 * 0.085;
            let (pose, (dx, seen)) = if self.scene == Scene::Land {
                let t = self.t - 0.82 - late;
                if t < 0. {
                    continue;
                }
                (
                    swoop(t, W - r.x + 60. + i as f32 * 40.),
                    trail(self.t - 1.08 - late, 130.),
                )
            } else {
                (None, (0., 1.))
            };
            let fly = pose.map(|p| (p, EYE, &mut sheet));
            let k = 1300. / (1300. + 260. * away);
            if i == 1 && self.wish != Wish::Windows {
                self.draw_dots(c, r, fly, (dx, seen));
                continue;
            }
            if i == 2 {
                if self.wish == Wish::Windows {
                    self.draw_keep(c, r, fly, (dx, seen));
                } else {
                    c.zoomed(k, r.x + r.w / 2., r.y + r.h / 2., |c| {
                        self.draw_keep(c, r, fly, (dx, seen));
                        c.round(r, RADIUS, [0.; 3], 0.7 * away);
                    });
                }
                continue;
            }
            c.zoomed(k, r.x + r.w / 2., r.y + r.h / 2., |c| {
                parts::card(c, &self.wall, &self.look, r, RADIUS, fly, |c| {
                    if i == 0 {
                        self.draw_main(c, r, scale, calm, (dx, seen))
                    } else {
                        self.draw_display(c, r, (dx, seen), 1., 1.)
                    }
                    c.round(r, RADIUS, [0.; 3], 0.7 * away);
                });
            });
        }
        self.sheet = sheet;
    }

    fn tint(&self) -> Tint {
        Tint {
            ink: self.look.ink,
            alert: self.look.alert,
            quiet: 0.62,
        }
    }

    fn draw_main(&self, c: &mut Canvas, r: Rect, scale: f32, calm: f32, (dx, seen): (f32, f32)) {
        let (x, inner) = (r.x + 27., r.w - 54.);
        let (first, options) = swap(self.pages[2].x);
        let (facts, router) = swap(self.pages[1].x);
        c.faded(seen * first, |c| {
            c.zoomed(scale, x, r.y + 21., |c| {
                let room = inner / scale;
                let fit = |c: &mut Canvas, w: &Words, f: Face, room: f32| {
                    f.size(f.size * (room / c.width(&w.text().replace('*', ""), f).max(1.)).min(1.))
                };
                let picture = if self.server.name.is_some() { 88. } else { 0. };
                let f = fit(c, &self.top, BIG, room - picture);
                self.top.draw(c, x + dx, r.y + 21., 9e3, f, 60., false, self.tint());
                let f = fit(c, &self.address, ADDRESS, room);
                self.address
                    .draw(c, x - 4. + dx, r.y + 81., 9e3, f, 116., false, self.tint());
                let f = fit(c, &self.under, BIG, room);
                self.under.draw(c, x + dx, r.y + 197., 9e3, f, 60., false, self.tint());
            })
        });
        if self.server.name.is_some() {
            parts::server(c, r.x + r.w - 27. - 68., r.y + 18., 68., calm * first);
        }
        c.faded(calm * first * facts, |c| {
            draw_facts(c, &self.look, &self.facts(), x, r.y + r.h - 21., inner)
        });
        c.faded(calm * router, |c| {
            let text = "Open the app or the page of your router, look for\n*DHCP reservation* and choose this address.";
            block(
                c,
                text,
                x,
                r.y + r.h - 25.,
                inner,
                face(19., 600, 0.),
                28.,
                true,
                self.tint(),
            );
        });
        c.faded(calm * options, |c| self.draw_options(c, r));
    }

    fn draw_options(&self, c: &mut Canvas, r: Rect) {
        let x = r.x + 27.;
        c.text("Options", x, BIG.base(r.y + 21., 60.), BIG, self.look.ink, 1.);
        for (i, (key, text)) in [("F2", "opens the Debian terminal"), ("F1", "comes back to this screen")]
            .into_iter()
            .enumerate()
        {
            let (y, f) = (r.y + 109. + i as f32 * 52., face(20., 600, 0.));
            let mut at = x;
            for key in ["Ctrl", "Alt", key] {
                at = self.cap(c, at, y, key, 0.) + 8.;
            }
            c.text(text, at + 6., f.base(y, 32.), f, self.look.ink, 0.8);
        }
        let how = match (self.state.ssh, self.server.switch) {
            (true, _) => (
                "On your computer",
                format!("ssh {}@{}", self.state.user, self.state.address),
            ),
            (_, true) => ("Turn it on", "in the Orbis settings".into()),
            _ => ("Turn it on with", "sudo orbis-ssh on".into()),
        };
        let ssh = ("SSH", if self.state.ssh { "On" } else { "Off" }.to_owned());
        draw_facts(c, &self.look, &[ssh, how], x, r.y + r.h - 21., r.w - 54.);
    }

    /// The dots, or the code for a phone, and what they say.
    fn draw_display(&self, c: &mut Canvas, r: Rect, (dx, seen): (f32, f32), shown: f32, text: f32) {
        let phone = self.pages[3].x;
        let (dots, there) = swap(phone);
        let k = ((r.w - 42.) / SIDE).min(1.);
        let (x, y) = (r.x + (r.w - SIDE * k) / 2., r.y + 21.);
        c.zoomed(k, x, y, |c| {
            let middle = (x + SIDE / 2., y + SIDE / 2.);
            c.faded(dots * shown, |c| {
                c.zoomed(1. - 0.12 * phone, middle.0, middle.1, |c| {
                    self.dots.draw(c, x, y, &self.look, self.wide.x.clamp(0., 1.))
                })
            });
            if let Some(code) = self.code.as_ref().filter(|_| there > 0.) {
                c.zoomed(0.88 + 0.12 * phone, middle.0, middle.1, |c| {
                    parts::code(c, rect(x, y, SIDE, SIDE), code, there)
                });
            }
        });
        // It gets too narrow for words while the card of Windows opens.
        c.faded(seen * text * (1. - unit(self.pull.x * 3.)), |c| {
            self.has
                .draw(c, r.x + 21. + dx, r.y + r.h - 15., 9e3, CARD, 30., true, self.tint())
        });
    }

    /// This card when it grows over everything, because the PC goes off.
    fn draw_dots(
        &self,
        c: &mut Canvas,
        r: Rect,
        fly: Option<(crate::motion::Pose, (f32, f32), &mut Vec<u32>)>,
        moves: (f32, f32),
    ) {
        let grown = self.gone.map_or(self.back, |t| self.grown(t));
        let all = everything(c);
        let r = r.toward(all, grown);
        if let Some(t) = self.gone {
            c.shadow(r, RADIUS, 110., 40., 0.6 * smooth(t / 0.3));
        }
        let text = self
            .gone
            .map_or(1. - unit(self.back * 3.), |t| 1. - smooth((t - 0.3) / 0.3));
        let shown = self.gone.map_or(1. - self.back, |_| 1.);
        parts::card(c, &self.wall, &self.look, r, RADIUS * (1. - grown), fly, |c| {
            c.round(r, RADIUS * (1. - grown), [0.; 3], grown);
            let low = rect(r.x, r.y + (r.h / 2. - 21. - SIDE / 2.) * grown, r.w, r.h);
            self.draw_display(c, low, moves, shown, text);
        });
    }

    fn draw_keep(
        &self,
        c: &mut Canvas,
        r: Rect,
        fly: Option<(crate::motion::Pose, (f32, f32), &mut Vec<u32>)>,
        (dx, seen): (f32, f32),
    ) {
        let windows = self.wish == Wish::Windows;
        let (gone, back) = if windows { (self.gone, self.back) } else { (None, 0.) };
        let grown = gone.map_or(back, |t| self.grown(t));
        let r = r.toward(everything(c), grown);
        if let Some(t) = gone {
            c.shadow(r, RADIUS, 110., 40., 0.6 * smooth(t / 0.3));
        }
        let text = gone.map_or(1. - unit(back * 3.), |t| 1. - smooth((t - 0.3) / 0.3));
        parts::card(c, &self.wall, &self.look, r, RADIUS * (1. - grown), fly, |c| {
            c.round(r, RADIUS * (1. - grown), [0.; 3], grown);
            let e = self.pull.x;
            let panes = gone.map_or(unit((e - 0.1) / 0.2), |t| 1. - smooth((t - 1.7) / 0.4)) * (1. - back);
            if panes > 0. {
                let size = 200. * lerp(0.45, 1., unit(e));
                let (x, y) = (r.x + r.w / 2., r.y + r.h / 2. - 12.);
                parts::windows(c, x - size / 2., y - size / 2., size, Some(self.panes()), panes);
            }
            c.faded(text, |c| {
                parts::key(
                    c,
                    rect(r.x + 21., r.y + 21., 56., 56.),
                    "W",
                    KEY,
                    &self.look,
                    if windows { self.pressed.x } else { 0. },
                );
                c.faded(seen, |c| {
                    self.hold_says
                        .draw(c, r.x + 21. + dx, r.y + r.h - 15., 9e3, CARD, 30., true, self.tint())
                });
            });
        });
    }
}

/// How much of the old and of the new is there. The new one waits until the old one has gone.
fn swap(k: f32) -> (f32, f32) {
    (unit(1. - 2. * k), unit(2. * k - 1.))
}

fn cap_width(c: &mut Canvas, key: &str) -> f32 {
    (c.width(key, LETTER) + 18.).max(CAP)
}

fn everything(c: &Canvas) -> Rect {
    rect(-c.ox / c.s, -c.oy / c.s, c.w as f32 / c.s, c.h as f32 / c.s)
}

fn shade(c: &mut Canvas) {
    let all = everything(c);
    c.round(all, 0., [0.; 3], 1.);
}

/// Names over values, with equal gaps between them and after the last one.
fn draw_facts(c: &mut Canvas, look: &Look, all: &[(&str, String)], x: f32, bottom: f32, room: f32) {
    let mut f = FACT;
    let wide = |c: &mut Canvas, f: Face| -> Vec<f32> {
        all.iter().map(|(k, v)| c.width(k, TERM).max(c.width(v, f))).collect()
    };
    let mut widths = wide(c, f);
    let most = room - 28. * (all.len() - 1) as f32;
    if widths.iter().sum::<f32>() > most {
        f = f.size(f.size * most / widths.iter().sum::<f32>());
        widths = wide(c, f);
    }
    let gap = if all.len() > 2 {
        ((room - widths.iter().sum::<f32>()) / all.len() as f32).max(24.)
    } else {
        84.
    };
    let mut at = x;
    for ((name, value), w) in all.iter().zip(widths) {
        c.text(name, at, TERM.base(bottom - 48., 20.), TERM, look.muted.0, look.muted.1);
        c.text(value, at, FACT.base(bottom - 28., 28.), f, look.ink, 1.);
        at += w + gap;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canvas::Type;

    const READY: &str = "stage=Starting Orbis\nready=1\naddress=192.168.1.24\nuser=sam\nwindows=keep\nssh=off\n";

    fn run(s: &mut Show, secs: f32) -> bool {
        (0..(secs * 60.) as usize).fold(true, |_, _| s.step(1. / 60.))
    }

    fn ready() -> Show {
        let mut s = Show::new(false, 5);
        s.tell(State::read(READY));
        run(&mut s, 9.);
        s
    }

    #[test]
    fn it_shows_the_address_once_the_server_answers_and_then_rests() {
        let mut s = Show::new(false, 5);
        s.tell(State::read(
            "stage=Starting Orbis\nabout=The first start takes a few minutes.\n",
        ));
        assert!(run(&mut s, 60.));
        assert_eq!(s.scene, Scene::Wake);
        s.tell(State::read(READY));
        assert!(!run(&mut s, 8.), "a finished screen must not draw");
        assert_eq!(s.scene, Scene::Rest);
        s.tell(State::read("stage=Waiting for the network\nready=0\n"));
        run(&mut s, 1.);
        assert_eq!(s.scene, Scene::Wake);
    }

    #[test]
    fn windows_starts_only_after_the_whole_hold() {
        let mut s = ready();
        for i in 0..170 {
            assert!(!s.hold(Wish::Windows, Some(i as f32 / 180.)));
            s.step(1. / 60.);
        }
        assert!(!s.hold(Wish::Windows, None));
        run(&mut s, 3.);
        assert_eq!((s.pull.x, s.full, s.gone.is_some()), (0., 0., false));
        assert!(s.hold(Wish::Windows, Some(1.)));
        assert!(!s.hold(Wish::Windows, Some(1.)), "it is asked for once");
    }

    #[test]
    fn without_windows_w_does_nothing() {
        let mut s = ready();
        s.tell(State::read(&READY.replace("windows=keep", "windows=")));
        assert!(!s.hold(Wish::Windows, Some(1.)));
        assert!(s.gone.is_none());
    }

    #[test]
    fn a_refused_restart_brings_the_address_back() {
        let mut s = ready();
        s.hold(Wish::Windows, Some(1.));
        run(&mut s, 3.);
        s.tell(State::read(&format!(
            "{READY}note=Updates are running. Try again when they finish.\n"
        )));
        assert!(s.gone.is_none());
        s.hold(Wish::Windows, None);
        assert!(!run(&mut s, 5.));
        assert_eq!((s.pull.x, s.back), (0., 0.));
        s.hold(Wish::Windows, Some(1.));
        run(&mut s, GIVE_UP + 1.);
        assert!(s.gone.is_none(), "a PC that does not restart shows its address again");
    }

    #[test]
    fn shutting_down_and_restarting_work_with_and_without_windows() {
        for keep in ["windows=keep", "windows="] {
            for wish in [Wish::Off, Wish::Restart] {
                let mut s = ready();
                s.tell(State::read(&READY.replace("windows=keep", keep)));
                assert!(!s.hold(wish, Some(0.5)));
                run(&mut s, 1.);
                assert!(s.wide.x > 0.3 && s.pull.x == 0.);
                s.hold(wish, None);
                assert!(!run(&mut s, 5.));
                assert_eq!((s.wide.x, s.sign()), (0., Sign::Space(1.)));
                assert!(s.hold(wish, Some(1.)));
                assert!(!s.hold(Wish::Windows, Some(1.)), "one thing at a time");
            }
        }
        let mut waking = Show::new(false, 5);
        assert!(!waking.hold(Wish::Off, Some(1.)), "nothing to press yet");
    }

    #[test]
    fn the_code_goes_away_once_somebody_used_it() {
        let mut s = ready();
        s.tell(State::read(&format!("{READY}code=4827\n")));
        assert_eq!(s.sign(), Sign::Code("4827".into()));
        s.tell(State::read(&format!("{READY}code=\n")));
        s.learn(Server {
            name: Some("Attic".into()),
            status: Status::Good("Backed up 2 h ago".into()),
            ..Server::default()
        });
        assert_eq!(s.sign(), Sign::Good);
    }

    #[test]
    fn keys_open_and_close_the_pages() {
        let mut s = ready();
        for (key, page) in [
            (b'k', Page::Router),
            (b'h', Page::Router),
            (27, Page::Main),
            (b'h', Page::Options),
            (b'h', Page::Main),
            (b'p', Page::Phone),
            (b'k', Page::Phone),
            (b'p', Page::Main),
            (b'k', Page::Router),
        ] {
            s.key(key);
            assert_eq!(s.page, page);
        }
        s.tell(State::read(&READY.replace(".24", ".25")));
        assert_eq!(s.page, Page::Main, "the guide never shows an old address");
        s.key(b'k');
        s.hold(Wish::Windows, Some(0.1));
        assert_eq!(s.page, Page::Main);
    }

    #[test]
    fn every_state_can_be_drawn_on_any_display() {
        let mut ty = Type::new();
        for (w, h) in [(640, 480), (1024, 768), (1920, 1080), (1080, 1920)] {
            let mut px = vec![0u32; w * h];
            let mut s = Show::new(false, 3);
            s.learn(Server {
                name: Some("A server with a very long name".into()),
                status: Status::Wrong("A drive is failing".into(), "A drive with a very long name 4000".into()),
                look: Some("ocean".into()),
                switch: true,
                host: "a".repeat(63),
                space: 2000.,
                free: 1200.,
            });
            s.tell(State::read(
                &READY
                    .replace("192.168.1.24", "192.168.178.123")
                    .replace("sam", &"m".repeat(24)),
            ));
            for i in 0..14 {
                if i == 11 {
                    s.hold(if w > 1100 { Wish::Off } else { Wish::Windows }, Some(1.));
                }
                run(&mut s, 0.7);
                s.draw(&mut Canvas::fit(&mut px, w, h, W, H, &mut ty));
                if i == 9 {
                    s.rest();
                }
            }
        }
    }
}
