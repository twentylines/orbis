//! The space of the server as dots, out of which its apps are made.
use crate::{
    canvas::{Canvas, Face, Rect, face, rect},
    look::{DARK, Look},
    motion::{Spring, bounce, lerp, smooth, unit},
};
use std::{f32::consts::TAU, sync::Arc};

pub const SIDE: f32 = 246.;
const N: usize = 12;
const DOT: f32 = 4.;
const PITCH: f32 = (SIDE - 2. * DOT) / (N - 1) as f32;
const MOST: usize = 36;
const GATHER: f32 = 0.7;
const LETTER: Face = face(40., 680, 0.);

/// A square picture, each pixel as 0xAARRGGBB.
#[derive(PartialEq, Debug)]
pub struct Picture {
    pub side: usize,
    pub px: Vec<u32>,
}

#[derive(Clone, Default, Debug, PartialEq)]
pub struct App {
    pub name: String,
    pub running: bool,
    pub picture: Option<Arc<Picture>>,
}

struct Item {
    app: App,
    t: f32,
    leaves: bool,
    at: [Spring; 3],
    lit: Spring,
}

impl Item {
    fn here(&self) -> bool {
        self.t > 0. && !self.leaves
    }
}

#[derive(Clone, Copy, Default)]
struct Dot {
    gathered: f32,
    to: (f32, f32),
}

pub struct Field {
    items: Vec<Item>,
    dots: [Dot; N * N],
    more: usize,
    used: Spring,
    age: f32,
}

fn spring(x: f32) -> Spring {
    Spring::new(x, 170., 24.)
}

/// How many apps stand in a row, so that each takes the place of whole dots.
fn row(n: usize) -> usize {
    match n {
        0..=9 => 3,
        10..=16 => 4,
        _ => 6,
    }
}

fn place(i: usize, n: usize) -> [f32; 3] {
    let each = N / row(n);
    let size = (each - 1) as f32 * PITCH + 2. * DOT;
    let at = |k: usize| (k * each) as f32 * PITCH + size / 2.;
    [at(i % row(n)), at(i / row(n)), size]
}

impl Field {
    pub fn new(still: bool) -> Self {
        Self {
            items: vec![],
            dots: [Dot::default(); N * N],
            more: 0,
            used: Spring::new(0., 60., 16.),
            age: if still { 9. } else { 0. },
        }
    }

    /// `used` is the part of the space that is taken.
    pub fn learn(&mut self, apps: &[App], used: f32, still: bool) {
        self.used.to = unit(used);
        self.more = if apps.len() > MOST { apps.len() - MOST + 1 } else { 0 };
        let apps = &apps[..if self.more > 0 { MOST - 1 } else { apps.len() }];
        let n = apps.len() + (self.more > 0) as usize;
        for item in &mut self.items {
            item.leaves = item.leaves || !apps.iter().any(|a| a.name == item.app.name);
        }
        let mut new = 0;
        for (i, app) in apps.iter().enumerate() {
            let (at, lit) = (place(i, n), app.running as u8 as f32);
            if let Some(item) = self.items.iter_mut().find(|x| !x.leaves && x.app.name == app.name) {
                item.app = app.clone();
                item.lit.to = lit;
                for (s, to) in item.at.iter_mut().zip(at) {
                    s.to = to;
                }
                continue;
            }
            self.items.push(Item {
                app: app.clone(),
                t: if still { 9. } else { -0.12 * new as f32 },
                leaves: false,
                at: at.map(spring),
                lit: spring(lit),
            });
            new += 1;
        }
        if still {
            self.used.snap();
            self.items.retain(|x| !x.leaves);
            self.cover(9.);
        }
    }

    /// Plays it from the start, `wait` seconds from now.
    pub fn begin(&mut self, wait: f32) {
        self.age = -wait;
        self.used.x = 0.;
        self.dots = [Dot::default(); N * N];
        self.items.retain(|x| !x.leaves);
        for (i, item) in self.items.iter_mut().enumerate() {
            item.t = -wait - 1.1 - 0.12 * i as f32;
            for s in item.at.iter_mut().chain([&mut item.lit]) {
                s.snap();
            }
        }
    }

    fn cover(&mut self, dt: f32) -> bool {
        let mut busy = false;
        for (i, dot) in self.dots.iter_mut().enumerate() {
            let (x, y) = spot(i);
            let over = self.items.iter().find(|item| {
                let half = item.at[2].to / 2.;
                item.here() && (x - item.at[0].to).abs() < half && (y - item.at[1].to).abs() < half
            });
            let last = self.more > 0 && i % N >= N - 2 && i / N >= N - 2;
            if let Some(item) = over {
                dot.to = (item.at[0].to, item.at[1].to);
            } else if last {
                dot.to = (SIDE - DOT - PITCH / 2., SIDE - DOT - PITCH / 2.);
            }
            let to = (over.is_some() || last) as u8 as f32;
            let step = (to - dot.gathered).clamp(-dt / GATHER, dt / GATHER);
            dot.gathered += step;
            busy |= step != 0.;
        }
        busy
    }

    pub fn step(&mut self, dt: f32) -> bool {
        self.age += dt;
        let mut busy = self.age < 1.4;
        for item in &mut self.items {
            item.t = if item.leaves {
                item.t.min(GATHER) - dt
            } else {
                item.t + dt
            };
            busy |= item.leaves || item.t < GATHER + 1.4;
            for s in item.at.iter_mut().chain([&mut item.lit]) {
                for _ in 0..4 {
                    s.step(dt / 4.);
                }
                if s.resting() { s.snap() } else { busy = true }
            }
        }
        self.items.retain(|x| !x.leaves || x.t > 0.);
        for _ in 0..4 {
            self.used.step(dt / 4.);
        }
        if self.used.resting() {
            self.used.snap()
        } else {
            busy = true
        }
        self.cover(dt) || busy
    }

    pub fn draw(&self, c: &mut Canvas, x0: f32, y0: f32, look: &Look) {
        let all = N * N;
        for (i, dot) in self.dots.iter().enumerate() {
            let pop = smooth((self.age - (i % N + i / N) as f32 * 0.034) / 0.3);
            let e = smooth(dot.gathered);
            let a = pop * (1. - smooth((dot.gathered - 0.72) / 0.28));
            if a <= 0.003 {
                continue;
            }
            let (x, y) = spot(i);
            let (dx, dy) = (x - dot.to.0, y - dot.to.1);
            let (s, k) = (e * TAU * 0.6).sin_cos();
            let (x, y) = if dot.gathered > 0. {
                (
                    dot.to.0 + (dx * k - dy * s) * (1. - e),
                    dot.to.1 + (dx * s + dy * k) * (1. - e),
                )
            } else {
                (x, y)
            };
            let full = unit(self.used.x * all as f32 - (all - 1 - i) as f32);
            let r = DOT * (pop + 0.5 * (pop * std::f32::consts::PI).sin()) * lerp(1., 0.7, e);
            c.dot(x0 + x, y0 + y, r, look.ink, 0.2 * a * (1. - full));
            c.dot(x0 + x, y0 + y, r, look.mark, a * full);
        }
        for item in &self.items {
            let [x, y, size] = [0, 1, 2].map(|i| item.at[i].x);
            let k = if item.leaves {
                smooth(item.t / GATHER)
            } else {
                bounce(item.t - GATHER * 0.72)
            };
            if k <= 0. {
                continue;
            }
            let r = rect(x0 + x - size / 2., y0 + y - size / 2., size, size).scaled(k);
            let lit = item.lit.x.clamp(0., 1.);
            match &item.app.picture {
                Some(p) => c.picture(r, r.w * 0.225, p, lerp(0.4, 1., lit) * unit(k * 2.), 1. - lit),
                None => tile(c, r, &first(&item.app.name), look, lerp(0.4, 1., lit) * unit(k * 2.)),
            }
        }
        if self.more > 0 {
            let [x, y, size] = place(MOST - 1, MOST);
            let r = rect(x0 + x - size / 2., y0 + y - size / 2., size, size);
            tile(c, r, &format!("+{}", self.more), look, smooth(self.age - 1.5));
        }
    }
}

fn spot(i: usize) -> (f32, f32) {
    (DOT + (i % N) as f32 * PITCH, DOT + (i / N) as f32 * PITCH)
}

fn first(name: &str) -> String {
    name.chars()
        .next()
        .map(|x| x.to_uppercase().collect())
        .unwrap_or_default()
}

fn tile(c: &mut Canvas, r: Rect, text: &str, look: &Look, a: f32) {
    c.round(r, r.w * 0.225, look.accent, a);
    let f = LETTER.size(r.w * if text.chars().count() > 1 { 0.42 } else { 0.52 });
    let w = c.width(text, f);
    c.text(text, r.x + (r.w - w) / 2., f.base(r.y, r.h), f, DARK, a);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apps(n: usize) -> Vec<App> {
        (0..n)
            .map(|i| App {
                name: format!("app-{i:02}"),
                running: true,
                picture: None,
            })
            .collect()
    }

    fn settle(f: &mut Field) {
        for _ in 0..1200 {
            if !f.step(1. / 60.) {
                return;
            }
        }
        panic!("the dots never rest");
    }

    fn free(f: &Field) -> usize {
        f.dots.iter().filter(|d| d.gathered == 0.).count()
    }

    #[test]
    fn apps_take_whole_dots_and_give_them_back() {
        let mut f = Field::new(false);
        settle(&mut f);
        for (n, left) in [
            (0, 144),
            (1, 128),
            (9, 0),
            (10, 54),
            (16, 0),
            (17, 76),
            (36, 0),
            (60, 0),
            (2, 112),
            (0, 144),
        ] {
            f.learn(&apps(n), 0.1, false);
            settle(&mut f);
            assert_eq!(
                (f.items.len(), free(&f)),
                (n.min(if n > MOST { 35 } else { 36 }), left),
                "{n} apps"
            );
        }
    }

    #[test]
    fn a_server_that_already_ran_shows_its_apps_at_once() {
        let mut f = Field::new(true);
        f.learn(&apps(4), 0.5, true);
        assert_eq!(free(&f), 80);
        assert!(!f.step(1. / 60.));
    }
}
