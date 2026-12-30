//! A small display of dots. It says how the server is, so that one look from across the room is enough.
use crate::{
    canvas::{Canvas, mix},
    look::Look,
    motion::{Spring, lerp, smooth, unit},
};
use std::f32::consts::{PI, TAU};

const N: usize = 12;
const ALL: usize = N * N;
/// Columns on each side that only appear when the card grows.
const MORE: usize = 8;
const DOT: f32 = 4.;
pub const SIDE: f32 = 246.;
const PITCH: f32 = (SIDE - 2. * DOT) / (N - 1) as f32;
/// What the card gains when all columns show.
pub const GAIN: f32 = 2. * MORE as f32 * PITCH;
const FAINT: f32 = 0.3;

type Rows = [&'static str; N];

const CHECK: Rows = [
    "            ",
    "            ",
    "          # ",
    "         ## ",
    "        ##  ",
    " #     ##   ",
    " ##   ##    ",
    "  ## ##     ",
    "   ###      ",
    "    #       ",
    "            ",
    "            ",
];
const ALERT: Rows = [
    "            ",
    "     ##     ",
    "     ##     ",
    "     ##     ",
    "     ##     ",
    "     ##     ",
    "     ##     ",
    "            ",
    "            ",
    "     ##     ",
    "     ##     ",
    "            ",
];
const ARROW: Rows = [
    "            ",
    "     ##     ",
    "    ####    ",
    "   ######   ",
    "  ## ## ##  ",
    "     ##     ",
    "     ##     ",
    "     ##     ",
    "     ##     ",
    "            ",
    "  ########  ",
    "            ",
];
const POWER: Rows = [
    "     ##     ",
    "     ##     ",
    "  #  ##  #  ",
    " ##  ##  ## ",
    "##   ##   ##",
    "##   ##   ##",
    "##        ##",
    "##        ##",
    " ##      ## ",
    " ###    ### ",
    "  ########  ",
    "    ####    ",
];
const RESTART: Rows = [
    "    ####   #",
    "  ####### ##",
    " ###    ####",
    " ##    #####",
    "##          ",
    "##          ",
    "##          ",
    "##        ##",
    " ##      ## ",
    " ###    ### ",
    "  ########  ",
    "    ####    ",
];
const DIGITS: [[&str; 5]; 10] = [
    [" ### ", "#   #", "#   #", "#   #", " ### "],
    ["  #  ", " ##  ", "  #  ", "  #  ", " ### "],
    ["#### ", "    #", " ### ", "#    ", "#####"],
    ["#### ", "    #", " ### ", "    #", "#### "],
    ["#   #", "#   #", "#####", "    #", "    #"],
    ["#####", "#    ", "#### ", "    #", "#### "],
    [" ### ", "#    ", "#### ", "#   #", " ### "],
    ["#####", "    #", "   # ", "  #  ", "  #  "],
    [" ### ", "#   #", " ### ", "#   #", " ### "],
    [" ### ", "#   #", " ####", "    #", " ### "],
];

#[derive(Clone, Debug, PartialEq)]
pub enum Sign {
    Code(String),
    Good,
    Wrong,
    Updating(Option<f32>),
    /// The part of the space that is taken.
    Space(f32),
    /// How much of the hold is over.
    Off(f32),
    Restart(f32),
}

impl Sign {
    /// Dots that fill up stay as large as the others, signs stand out.
    fn fills(&self) -> bool {
        matches!(self, Self::Space(_) | Self::Updating(Some(_)))
    }

    fn dots(&self) -> [f32; ALL] {
        let on = |rows: &Rows, i: usize| rows[i / N].as_bytes()[i % N] == b'#';
        let drawn = |rows: &Rows| std::array::from_fn(|i| on(rows, i) as u8 as f32);
        let filled = |k: f32| std::array::from_fn(|i| unit(k * ALL as f32 - (ALL - 1 - i) as f32));
        // Lights up clockwise from the top.
        let held = |rows: &Rows, k: f32| {
            std::array::from_fn(|i| {
                let (x, y) = ((i % N) as f32 - 5.5, (i / N) as f32 - 5.5);
                // The bar of the power sign falls in from above.
                let turn = if x.abs() < 1. && y < 0. {
                    (y + 5.5) * 0.008
                } else {
                    x.atan2(-y).rem_euclid(TAU) / TAU
                };
                on(rows, i) as u8 as f32 * lerp(FAINT, 1., unit((k * 1.06 - turn) / 0.06))
            })
        };
        match self {
            Self::Code(code) => {
                let mut all = [0.; ALL];
                for (at, digit) in code
                    .bytes()
                    .take(4)
                    .filter_map(|b| DIGITS.get(b.wrapping_sub(b'0') as usize))
                    .enumerate()
                {
                    for (y, row) in digit.iter().enumerate() {
                        for (x, _) in row.bytes().enumerate().filter(|(_, b)| *b == b'#') {
                            all[(at / 2 * 7 + y) * N + at % 2 * 7 + x] = 1.;
                        }
                    }
                }
                all
            }
            Self::Good => drawn(&CHECK),
            Self::Wrong => drawn(&ALERT),
            Self::Updating(None) => drawn(&ARROW),
            Self::Updating(Some(k)) | Self::Space(k) => filled(*k),
            Self::Off(k) => held(&POWER, *k),
            Self::Restart(k) => held(&RESTART, *k),
        }
    }
}

pub struct Dots {
    sign: Sign,
    want: [f32; ALL],
    lit: [Spring; ALL],
    alarm: [f32; ALL],
    size: f32,
    t: f32,
    age: f32,
    /// Seconds since the hold was long enough.
    pub over: Option<f32>,
}

fn spring(x: f32) -> Spring {
    Spring::new(x, 420., 24.)
}

fn wait(i: usize, fills: bool) -> f32 {
    if fills {
        (ALL - 1 - i) as f32 * 0.005
    } else {
        ((i % N) as f32 - 5.5).hypot((i / N) as f32 - 5.5) * 0.045
    }
}

impl Dots {
    pub fn new(still: bool) -> Self {
        Self {
            sign: Sign::Space(0.),
            want: [0.; ALL],
            lit: std::array::from_fn(|_| spring(0.)),
            alarm: [0.; ALL],
            size: 0.25,
            t: 9.,
            age: if still { 9. } else { 0. },
            over: None,
        }
    }

    pub fn show(&mut self, sign: Sign, at_once: bool) {
        if self.sign == sign {
            return;
        }
        let same =
            !matches!(sign, Sign::Code(_)) && std::mem::discriminant(&self.sign) == std::mem::discriminant(&sign);
        if !same || sign.fills() != self.sign.fills() {
            self.t = 0.;
        }
        self.want = sign.dots();
        self.sign = sign;
        if at_once {
            let alarm = (self.sign == Sign::Wrong) as u8 as f32;
            self.lit = self.want.map(spring);
            (self.alarm, self.size, self.t) = ([alarm; ALL], self.wide(), 9.);
        }
    }

    /// Plays it from the start, `wait` seconds from now.
    pub fn begin(&mut self, wait: f32) {
        (self.age, self.t) = (-wait, -wait - 0.5);
        self.lit = std::array::from_fn(|_| spring(0.));
    }

    fn wide(&self) -> f32 {
        if self.sign.fills() { 0.25 } else { 0.8 }
    }

    pub fn step(&mut self, dt: f32) -> bool {
        self.age += dt;
        self.t += dt;
        let k = 1. - (-dt * 12.).exp();
        let mut busy = self.age < 1.2 || self.t < 1.2;
        let (fills, alarm, size) = (self.sign.fills(), (self.sign == Sign::Wrong) as u8 as f32, self.wide());
        self.size = lerp(self.size, size, k);
        for i in 0..ALL {
            if self.t < wait(i, fills) {
                continue;
            }
            let lit = &mut self.lit[i];
            lit.to = self.want[i];
            let parts = (dt * 60.).ceil().clamp(1., 6.);
            for _ in 0..parts as usize {
                lit.step((dt / parts).min(0.03));
            }
            if lit.resting() {
                lit.snap();
            } else {
                busy = true;
            }
            let now = &mut self.alarm[i];
            *now = lerp(*now, alarm, k);
            if (*now - alarm).abs() < 0.004 {
                *now = alarm;
            } else {
                busy = true;
            }
        }
        busy
    }

    /// How a dot is lit, how much larger it is and how much of it is left, `t` seconds after the hold.
    fn ending(&self, t: f32, x: f32, y: f32, lit: f32) -> (f32, f32, f32) {
        let far = x.hypot(y);
        if matches!(self.sign, Sign::Restart(_)) {
            let (sin, cos) = (TAU * 0.75 * (t - 0.05).max(0.).powi(2)).sin_cos();
            let (u, v) = (x * cos + y * sin + 5.5, y * cos - x * sin + 5.5);
            let at = |x: f32, y: f32| {
                let inside = (0. ..12.).contains(&x) && (0. ..12.).contains(&y);
                (inside && RESTART[y as usize].as_bytes()[x as usize] == b'#') as u8 as f32
            };
            let (a, b) = (u.floor(), v.floor());
            let row = |y: f32| lerp(at(a, y), at(a + 1., y), u - a);
            let lit = smooth((lerp(row(b), row(b + 1.), v - b) - 0.2) / 0.6);
            let left = lerp(16., -0.6, smooth((t - 0.95) / 0.65));
            return (lit, 0., smooth((left + 0.6 - far) / 1.8));
        }
        // A wave runs out, then the picture falls into a line and the line into a point, like on an old television.
        let ring = (far - t * 24.) / 1.5;
        let wave = (-ring * ring).exp() * (1. - unit(t / 0.75));
        let line = if y.abs() < 1. { smooth((t - 0.68) / 0.22) } else { 0. };
        let high = lerp(7., 0.2, smooth((t - 0.5) / 0.42));
        let wide = lerp(16., -0.4, smooth((t - 1.) / 0.5));
        let left = smooth((high + 0.9 - y.abs()) / 0.9) * smooth((wide + 0.9 - x.abs()) / 1.2);
        let point = if far < 1. { smooth((t - 1.05) / 0.35) } else { 0. };
        (lit.max(line).max(0.75 * wave), 0.6 * wave + 0.7 * point, left)
    }

    /// `more` says how much of the columns beside it is there.
    pub fn draw(&self, c: &mut Canvas, x0: f32, y0: f32, look: &Look, more: f32) {
        let fills = self.sign.fills();
        for y in 0..N {
            for x in 0..N + 2 * MORE {
                let (at, inside) = (x as f32 - MORE as f32, (MORE..MORE + N).contains(&x));
                let far = if inside {
                    0.
                } else {
                    (at.max(11. - at) - 11.) / MORE as f32
                };
                let there = if inside {
                    1.
                } else {
                    smooth((more * 1.6 - far * 0.6).max(0.))
                };
                let pop = smooth((self.age - (at.max(0.) + y as f32) * 0.034) / 0.3) * there;
                let (mut lit, mut alarm, mut larger, mut left) = (0., 0., 0., 1.);
                if inside {
                    let i = y * N + x - MORE;
                    let ring = (self.t - wait(i, fills) - 0.08) / 0.12;
                    larger = if fills { 0. } else { 0.35 * (-ring * ring).exp() };
                    (lit, alarm) = (self.lit[i].x, self.alarm[i]);
                }
                if let Some(t) = self.over {
                    let swell;
                    (lit, swell, left) = self.ending(t, at - 5.5, y as f32 - 5.5, lit);
                    larger += swell;
                }
                let r = DOT * (pop + 0.5 * (pop * PI).sin()) * (1. + self.size * lit.max(0.) + larger) * left;
                if r < 0.05 {
                    continue;
                }
                let (px, py) = (x0 + DOT + at * PITCH, y0 + DOT + y as f32 * PITCH);
                let lit = unit(lit);
                c.dot(px, py, r, look.ink, 0.2 * (1. - lit) * pop * left);
                c.dot(px, py, r, mix(look.mark, look.alert, alarm), lit * pop);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_rests_once_a_sign_is_shown() {
        let mut dots = Dots::new(false);
        let signs = [
            Sign::Space(0.1),
            Sign::Code("4827".into()),
            Sign::Good,
            Sign::Updating(None),
            Sign::Wrong,
            Sign::Off(1.),
        ];
        for sign in signs {
            dots.show(sign.clone(), false);
            let steps = (0..600).take_while(|_| dots.step(1. / 60.)).count();
            assert!(steps < 300, "{sign:?} never rests");
            assert_eq!(dots.lit.map(|lit| lit.x), sign.dots());
        }
    }

    #[test]
    fn the_ending_starts_from_the_sign_and_leaves_nothing() {
        for sign in [Sign::Off(1.), Sign::Restart(1.)] {
            let mut dots = Dots::new(true);
            dots.show(sign.clone(), true);
            let all = |t: f32| -> Vec<_> {
                let place = |i: usize| ((i % N) as f32 - 5.5, (i / N) as f32 - 5.5);
                let one = |(i, lit): (usize, &f32)| (*lit, dots.ending(t, place(i).0, place(i).1, *lit));
                dots.want.iter().enumerate().map(one).collect()
            };
            for (was, (lit, _, left)) in all(0.) {
                assert!((0. ..0.76).contains(&(lit - was)) && left > 0.99, "{sign:?} jumps");
            }
            assert!(all(1.7).iter().all(|(_, (_, _, left))| *left < 0.01), "{sign:?} stays");
        }
    }

    #[test]
    fn every_code_looks_different_and_fits() {
        let all: Vec<_> = (0..10).map(|d| Sign::Code(format!("{d}{d}{d}{d}")).dots()).collect();
        for (i, one) in all.iter().enumerate() {
            assert!(one.contains(&1.));
            assert!(all[..i].iter().all(|other| other != one), "{i}");
        }
        assert_eq!(Sign::Code("12a".into()).dots()[7 * N..], [0.; 5 * N]);
        assert_eq!(Sign::Off(0.).dots().iter().filter(|lit| **lit > FAINT).count(), 0);
        assert_eq!(
            Sign::Restart(1.)
                .dots()
                .iter()
                .filter(|lit| **lit > 0. && **lit < 1.)
                .count(),
            0
        );
    }
}
