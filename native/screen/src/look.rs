use crate::canvas::{Rgb, bands, hex, mix, pack};

const W: usize = 48;
const H: usize = 30;
const PICTURES: &[u8] = include_bytes!("../assets/walls.rgb");

const LOOKS: [(&str, u32, u32, u32); 6] = [
    ("frost", 0x6c9b88, 0xb5d0c4, 0x3b6d5d),
    ("ocean", 0x527a9e, 0xa9c8e6, 0x2a5f96),
    ("forest", 0x54765e, 0xb0d3b8, 0x2f6b43),
    ("amber", 0xe2bc25, 0xecd58a, 0x806207),
    ("burgundy", 0xb43852, 0xeeb0bd, 0x94304a),
    ("graphite", 0x777a82, 0xcdd0d6, 0x50555f),
];

#[derive(Clone, Copy, PartialEq)]
pub struct Look {
    pub at: usize,
    pub light: bool,
    pub ink: Rgb,
    /// Secondary text, and how solid it is.
    pub muted: (Rgb, f32),
    /// A light surface on a card, and how solid it is at rest and under the pointer.
    pub fill: (f32, f32),
    pub edge: f32,
    pub accent: Rgb,
    /// The Orbis mark and its dots on a card.
    pub mark: Rgb,
    pub vivid: Rgb,
    pub alert: Rgb,
}

/// Text and signs on the accent colour.
pub const DARK: Rgb = hex(0x0f1f1a);
/// Text next to the cards, in every look.
pub const PALE: Rgb = hex(0xedf5f1);

impl Look {
    pub fn count() -> usize {
        LOOKS.len()
    }

    pub fn find(name: &str) -> Option<usize> {
        LOOKS.iter().position(|l| l.0 == name)
    }

    pub fn name(&self) -> &'static str {
        LOOKS[self.at].0
    }

    pub fn new(at: usize, light: bool) -> Self {
        let (_, theme, accent, deep) = LOOKS[at % LOOKS.len()];
        if light {
            return Self {
                at,
                light,
                ink: hex(0x13211d),
                muted: (hex(0x1c302a), 0.82),
                fill: (0.5, 0.75),
                edge: 0.5,
                accent: hex(accent),
                mark: hex(deep),
                vivid: hex(deep),
                alert: hex(0x9c2f1c),
            };
        }
        Self {
            at,
            light,
            ink: hex(0xedf5f1),
            muted: (hex(0xcddcd5), 0.86),
            fill: (0.1, 0.17),
            edge: 0.13,
            accent: hex(accent),
            mark: hex(accent),
            vivid: vivid(hex(theme)),
            alert: hex(0xffb4a4),
        }
    }
}

fn vivid(c: Rgb) -> Rgb {
    let v = c.map(|x| x / 255.);
    let (a, b) = (v[0].max(v[1]).max(v[2]), v[0].min(v[1]).min(v[2]));
    let k = if a - b < 0.06 { 1. } else { (0.46 / (a - b)).min(2.4) };
    v.map(|x| (0.7 + (x - (a + b) / 2.) * k).clamp(0., 1.) * 255.)
}

fn filter(c: Rgb, bright: f32, sat: f32) -> Rgb {
    let grey = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    c.map(|v| ((grey + (v - grey) * sat) * bright).clamp(0., 255.))
}

type Small = Vec<Rgb>;

fn blur(from: &Small, sigma: f32) -> Small {
    let n = (sigma * 3.).ceil() as i32;
    let weight = |k: i32| (-(k * k) as f32 / (2. * sigma * sigma)).exp();
    let total: f32 = (-n..=n).map(weight).sum();
    let pass = |from: &Small, dx: i32, dy: i32| -> Small {
        (0..W * H)
            .map(|i| {
                let (x, y) = ((i % W) as i32, (i / W) as i32);
                let mut c = [0.; 3];
                for k in -n..=n {
                    let p = from[(y + dy * k).clamp(0, H as i32 - 1) as usize * W
                        + (x + dx * k).clamp(0, W as i32 - 1) as usize];
                    for j in 0..3 {
                        c[j] += p[j] * weight(k) / total;
                    }
                }
                c
            })
            .collect()
    };
    pass(&pass(from, 1, 0), 0, 1)
}

fn taps(at: f32, n: usize) -> ([usize; 4], [f32; 4]) {
    let i = at.floor();
    let t = at - i;
    let w = [
        (1. - t).powi(3) / 6.,
        (3. * t * t * t - 6. * t * t + 4.) / 6.,
        (-3. * t * t * t + 3. * t * t + 3. * t + 1.) / 6.,
        t * t * t / 6.,
    ];
    ([-1, 0, 1, 2].map(|k| (i as i32 + k).clamp(0, n as i32 - 1) as usize), w)
}

fn enlarge(from: &Small, w: usize, h: usize) -> Vec<u32> {
    let mut out = vec![0; w * h];
    let across: Vec<_> = (0..w)
        .map(|x| taps((x as f32 + 0.5) / w as f32 * W as f32 - 0.5, W))
        .collect();
    // Eight by eight thresholds hide the steps between two colours.
    let step = |x: usize, y: usize| {
        let (a, b) = (x ^ y, y);
        let v = (a & 1) << 5 | (b & 1) << 4 | (a & 2) << 2 | (b & 2) << 1 | (a & 4) >> 1 | (b & 4) >> 2;
        (v as f32 + 0.5) / 64.
    };
    bands(&mut out, w, |first, part| {
        for (k, row) in part.chunks_exact_mut(w).enumerate() {
            let y = first + k;
            let (ys, yw) = taps((y as f32 + 0.5) / h as f32 * H as f32 - 0.5, H);
            let line: [Rgb; W] =
                std::array::from_fn(|x| [0, 1, 2].map(|j| (0..4).map(|t| from[ys[t] * W + x][j] * yw[t]).sum()));
            for (x, px) in row.iter_mut().enumerate() {
                let (xs, xw) = &across[x];
                let d = step(x & 7, y & 7);
                *px = pack([0, 1, 2].map(|j| {
                    line[xs[0]][j] * xw[0]
                        + line[xs[1]][j] * xw[1]
                        + line[xs[2]][j] * xw[2]
                        + line[xs[3]][j] * xw[3]
                        + d
                }));
            }
        }
    });
    out
}

/// The blurred wallpaper of a look, as it is and as it shows through a card.
#[derive(Default)]
pub struct Wall {
    pub bare: Vec<u32>,
    pub glass: Vec<u32>,
    of: Option<(usize, bool, usize, usize)>,
}

impl Wall {
    pub fn ready(&mut self, look: &Look, w: usize, h: usize) {
        if self.of == Some((look.at, look.light, w, h)) {
            return;
        }
        self.of = Some((look.at, look.light, w, h));
        let from = &PICTURES[look.at * W * H * 3..][..W * H * 3];
        let (bright, sat) = if look.light { (0.62, 1.2) } else { (0.5, 1.25) };
        let small: Small = from
            .as_chunks::<3>()
            .0
            .iter()
            .map(|p| filter([p[0] as f32, p[1] as f32, p[2] as f32], bright, sat))
            .collect();
        let (pane, solid) = if look.light {
            (hex(0xf0f6f3), 0.84)
        } else {
            (hex(0x090e0e), 0.62)
        };
        let a = 0.09 + 0.91 * solid;
        let tint = mix(pane, hex(LOOKS[look.at].1), 0.09 / a);
        let (bright, sat) = if look.light { (1., 1.4) } else { (0.5, 1.5) };
        let glass = blur(&small, 1.5)
            .into_iter()
            .map(|c| mix(filter(c, bright, sat), tint, a))
            .collect();
        (self.bare, self.glass) = (enlarge(&small, w, h), enlarge(&glass, w, h));
    }
}
