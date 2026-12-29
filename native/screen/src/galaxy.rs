use crate::{
    canvas::{Canvas, Rgb, mix},
    motion::{Rng, lerp, smooth, unit},
};
use std::f32::consts::TAU;

pub const PARTS: usize = 2600;

/// One arm of the Orbis mark in a square of 64, as Bézier curves.
const ARM: [(f32, f32); 49] = [
    (32.19, 27.),
    (31.93, 26.82),
    (31.25, 26.2),
    (30.65, 25.92),
    (30.06, 25.65),
    (29.34, 25.44),
    (28.61, 25.37),
    (27.87, 25.31),
    (27.03, 25.34),
    (26.23, 25.54),
    (25.42, 25.73),
    (24.55, 26.05),
    (23.76, 26.53),
    (22.97, 27.01),
    (22.17, 27.64),
    (21.49, 28.39),
    (20.81, 29.15),
    (20.17, 30.07),
    (19.7, 31.07),
    (19.23, 32.08),
    (18.85, 33.24),
    (18.66, 34.43),
    (18.48, 35.63),
    (18.44, 36.95),
    (18.6, 38.24),
    (18.77, 39.54),
    (19.12, 40.91),
    (19.68, 42.2),
    (20.23, 43.49),
    (20.99, 44.81),
    (21.94, 45.98),
    (22.89, 47.15),
    (24.05, 48.28),
    (25.36, 49.21),
    (26.67, 50.14),
    (28.19, 50.96),
    (29.79, 51.54),
    (31.39, 52.12),
    (33.18, 52.54),
    (34.98, 52.68),
    (36.78, 52.81),
    (38.71, 52.74),
    (40.58, 52.38),
    (42.45, 52.02),
    (44.4, 51.4),
    (46.2, 50.52),
    (48., 49.63),
    (49.8, 48.47),
    (51.38, 47.08),
];
const REST: [(f32, f32); 6] = [
    (52.96, 45.69),
    (54.47, 44.01),
    (55.69, 42.17),
    (56.91, 40.33),
    (58.2, 37.06),
    (58.7, 36.03),
];

/// `n + 1` points along the arm, all equally far apart.
pub fn arm(n: usize) -> Vec<(f32, f32)> {
    let all: Vec<_> = ARM.iter().chain(&REST).copied().collect();
    let mut fine = vec![all[0]];
    for c in all.windows(4).step_by(3) {
        for k in 1..=24 {
            let t = k as f32 / 24.;
            let u = 1. - t;
            let w = [u * u * u, 3. * u * u * t, 3. * u * t * t, t * t * t];
            fine.push(((0..4).map(|i| c[i].0 * w[i]).sum(), (0..4).map(|i| c[i].1 * w[i]).sum()));
        }
    }
    let gap = |a: (f32, f32), b: (f32, f32)| (a.0 - b.0).hypot(a.1 - b.1);
    let whole: f32 = fine.windows(2).map(|w| gap(w[0], w[1])).sum();
    let (mut k, mut gone) = (0, 0.);
    (0..=n)
        .map(|i| {
            let want = whole * i as f32 / n as f32;
            while k + 2 < fine.len() && gone + gap(fine[k], fine[k + 1]) < want {
                gone += gap(fine[k], fine[k + 1]);
                k += 1;
            }
            let t = unit((want - gone) / gap(fine[k], fine[k + 1]));
            (lerp(fine[k].0, fine[k + 1].0, t), lerp(fine[k].1, fine[k + 1].1, t))
        })
        .collect()
}

pub struct Part {
    pub r: f32,
    pub angle: f32,
    pub bright: f32,
    pub n: f32,
    pub u: f32,
    pub w: f32,
    /// From 0 in the middle to 1 at the edge: the order in which the parts arrive.
    pub rank: f32,
    pub phase: f32,
    pub there: f32,
}

pub struct Galaxy {
    pub parts: Vec<Part>,
    pub turn: f32,
}

impl Default for Galaxy {
    fn default() -> Self {
        Self::new()
    }
}

impl Galaxy {
    pub fn new() -> Self {
        let (path, mut g) = (arm(800), Rng(11));
        let mut parts: Vec<Part> = (0..PARTS)
            .map(|_| {
                let k = g.f();
                let (r, angle, bright) = if k < 0.05 {
                    (g.gauss().abs() * 0.045, g.f() * TAU, 0.95)
                } else if k < 0.16 {
                    (0.1 + g.f().powf(0.7) * 1.1, g.f() * TAU, 0.34)
                } else {
                    let at = g.f().powf(0.92);
                    let ((x, y), core) = (path[(at * 800.) as usize], g.f() < 0.72);
                    let w = 32. * if core { 0.014 + 0.018 * at } else { 0.045 + 0.05 * at };
                    let (l, t) = (x - 32. + g.gauss() * w, y - 32. + g.gauss() * w);
                    (
                        l.hypot(t) / 28.,
                        t.atan2(l) + (g.f() * 3.).floor() * TAU / 3.,
                        if core { 0.95 } else { 0.45 },
                    )
                };
                let (n, u, w) = (g.f(), g.f(), g.f());
                Part {
                    r,
                    angle,
                    bright,
                    n,
                    u,
                    w,
                    rank: unit(r * 0.82 + g.f() * 0.18),
                    phase: g.f() * TAU,
                    there: 0.,
                }
            })
            .collect();
        parts.sort_by(|a, b| a.rank.total_cmp(&b.rank));
        for (i, p) in parts.iter_mut().enumerate() {
            p.rank = i as f32 / PARTS as f32;
        }
        Self { parts, turn: 0. }
    }
}

/// The colours the parts of a galaxy take, from deep to bright.
pub struct Tones {
    pub all: [Rgb; 4],
    pub add: bool,
}

impl Tones {
    pub fn new(vivid: Rgb, tint: Rgb, add: bool) -> Self {
        let far = if add { [255.; 3] } else { [10., 24., 19.] };
        Self {
            all: [
                vivid,
                mix(vivid, tint, 0.75),
                mix(tint, far, 0.35),
                mix(tint, far, 0.85),
            ],
            add,
        }
    }

    pub fn of(&self, p: &Part) -> Rgb {
        self.all[(p.r < 0.3) as usize
            + if p.u < 0.5 {
                (p.r <= 0.62) as usize
            } else if p.u < 0.84 {
                1
            } else {
                2
            }]
    }

    pub fn draw(&self, c: &mut Canvas, (x, y): (f32, f32), r: f32, col: Rgb, a: f32) {
        if self.add {
            c.spark(x, y, r, col, a)
        } else {
            c.dot(x, y, r, col, a)
        }
    }
}

pub fn twinkle(p: &Part, t: f32) -> f32 {
    1. - 0.12 * (1. - (t * 1.7 + p.phase * 9.).sin())
}

impl Galaxy {
    /// The whole mark around `(x, y)`. `awake` gathers it out of the dark, `fly` moves it towards a place while its parts lag behind.
    #[allow(clippy::too_many_arguments)]
    pub fn draw(
        &self,
        c: &mut Canvas,
        tones: &Tones,
        (x, y): (f32, f32),
        radius: f32,
        awake: f32,
        fly: Option<(f32, (f32, f32), f32)>,
        a: f32,
        t: f32,
    ) {
        if a <= 0.003 {
            return;
        }
        for (i, p) in self.parts.iter().enumerate() {
            let w = if awake >= 1. {
                1.
            } else {
                smooth(awake * 1.35 - p.rank * 0.35)
            };
            let mut r = lerp(
                radius * (1.5 + p.n),
                radius * p.r * (1. + 0.012 * (t * 1.1 + p.phase).sin()),
                w,
            );
            let angle = p.angle + self.turn - (1. - w) * (1.2 + p.n);
            let (mut alpha, mut size) = (p.bright * smooth(w * 1.6), 0.95 + 1.3 * p.w * p.bright);
            let (mut cx, mut cy) = (x, y);
            if let Some((since, to, end)) = fly {
                let (l, all) = (smooth((since - p.n.powi(4) * 0.2) / 1.02), smooth(since / 1.02));
                let bend = -0.085 * (std::f32::consts::PI * all).sin();
                let (dx, dy) = (to.0 - x, to.1 - y);
                (cx, cy) = (x + dx * l - dy * bend, y + dy * l + dx * bend);
                r *= lerp(1., end / radius, l);
                alpha *= lerp(1., 0.22, l * l);
                size *= lerp(1., 0.6, l);
            }
            let _ = i;
            tones.draw(
                c,
                (cx + r * angle.cos(), cy + r * angle.sin()),
                size,
                tones.of(p),
                a * alpha * twinkle(p, t),
            );
        }
    }
}
