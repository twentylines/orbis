use crate::field::Picture;
use crate::motion::Pose;
use std::{collections::HashMap, rc::Rc, thread};
use swash::{
    FontRef,
    scale::{Render, ScaleContext, Source},
    shape::ShapeContext,
    zeno::{Format, Vector},
};

pub type Rgb = [f32; 3];

pub const WHITE: Rgb = [255.; 3];

pub const fn hex(v: u32) -> Rgb {
    [(v >> 16 & 255) as f32, (v >> 8 & 255) as f32, (v & 255) as f32]
}

pub fn mix(a: Rgb, b: Rgb, t: f32) -> Rgb {
    let t = t.clamp(0., 1.);
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
}

#[inline(always)]
pub fn pack(c: Rgb) -> u32 {
    (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32
}

#[inline(always)]
pub fn over(dst: &mut u32, c: Rgb, a: f32) {
    if a <= 0.003 {
        return;
    }
    let a = a.min(1.);
    let d = hex(*dst);
    *dst = pack([0, 1, 2].map(|i| d[i] + (c[i] - d[i]) * a + 0.5));
}

#[inline(always)]
pub fn light(dst: &mut u32, c: Rgb, a: f32) {
    if a <= 0.003 {
        return;
    }
    let d = hex(*dst);
    *dst = pack([0, 1, 2].map(|i| (d[i] + c[i] * a + 0.5).min(255.)));
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

pub const fn rect(x: f32, y: f32, w: f32, h: f32) -> Rect {
    Rect { x, y, w, h }
}

impl Rect {
    pub fn has(&self, x: f32, y: f32) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }

    pub fn grow(&self, d: f32) -> Rect {
        rect(self.x - d, self.y - d, self.w + 2. * d, self.h + 2. * d)
    }

    pub fn scaled(&self, k: f32) -> Rect {
        rect(
            self.x + self.w * (1. - k) / 2.,
            self.y + self.h * (1. - k) / 2.,
            self.w * k,
            self.h * k,
        )
    }

    pub fn meet(&self, o: Rect) -> Rect {
        let (x, y) = (self.x.max(o.x), self.y.max(o.y));
        rect(
            x,
            y,
            ((self.x + self.w).min(o.x + o.w) - x).max(0.),
            ((self.y + self.h).min(o.y + o.h) - y).max(0.),
        )
    }
}

#[derive(Clone, Copy)]
pub struct Face {
    pub size: f32,
    pub weight: u16,
    pub track: f32,
    pub even: bool,
}

pub const fn face(size: f32, weight: u16, track: f32) -> Face {
    Face {
        size,
        weight,
        track,
        even: false,
    }
}

impl Face {
    pub const fn even(self) -> Self {
        Self { even: true, ..self }
    }

    pub const fn size(self, size: f32) -> Self {
        Self { size, ..self }
    }

    /// The baseline of a line of text that is `line` high and starts at `top`.
    pub fn base(&self, top: f32, line: f32) -> f32 {
        top + (line - 1.326 * self.size) / 2. + self.size
    }
}

struct Glyph {
    left: i32,
    top: i32,
    w: usize,
    data: Vec<u8>,
}

type Line = Rc<(Vec<(u16, f32)>, f32)>;
type Shade = (u16, u32, u16, u8, u8);

pub struct Type {
    font: FontRef<'static>,
    shape: ShapeContext,
    scale: ScaleContext,
    glyphs: HashMap<Shade, Glyph>,
    lines: HashMap<(u16, bool), HashMap<String, Line>>,
}

impl Default for Type {
    fn default() -> Self {
        Self::new()
    }
}

impl Type {
    pub fn new() -> Self {
        let font = FontRef::from_index(include_bytes!("../assets/SourceSans3.ttf"), 0).unwrap();
        Self {
            font,
            shape: ShapeContext::new(),
            scale: ScaleContext::new(),
            glyphs: HashMap::new(),
            lines: HashMap::new(),
        }
    }

    pub fn width(&mut self, text: &str, f: Face) -> f32 {
        let l = self.line(text, f);
        (l.1 + l.0.len() as f32 * f.track) * f.size
    }

    fn line(&mut self, text: &str, f: Face) -> Line {
        let key = (f.weight, f.even);
        if let Some(l) = self.lines.get(&key).and_then(|m| m.get(text)) {
            return l.clone();
        }
        let mut shaper = self
            .shape
            .builder(self.font)
            .size(1000.)
            .variations(&[("wght", f.weight as f32)])
            .features(&[("tnum", f.even as u16)])
            .build();
        shaper.add_str(text);
        let (mut x, mut out) = (0., Vec::new());
        shaper.shape_with(|c| {
            for g in c.glyphs {
                out.push((g.id, (x + g.x) / 1000.));
                x += g.advance;
            }
        });
        let line = Rc::new((out, x / 1000.));
        if self.lines.values().map(HashMap::len).sum::<usize>() > 600 {
            self.lines.clear();
        }
        self.lines.entry(key).or_default().insert(text.to_owned(), line.clone());
        line
    }

    fn glyph(&mut self, key: Shade) -> &Glyph {
        if self.glyphs.len() > 4000 && !self.glyphs.contains_key(&key) {
            self.glyphs.clear();
        }
        let (id, px, weight, fx, fy) = key;
        self.glyphs.entry(key).or_insert_with(|| {
            let mut scaler = self
                .scale
                .builder(self.font)
                .size(px as f32 / 16.)
                .hint(false)
                .variations(&[("wght", weight as f32)])
                .build();
            Render::new(&[Source::Outline])
                .format(Format::Alpha)
                .offset(Vector::new(fx as f32 / 4., -(fy as f32) / 4.))
                .render(&mut scaler, id)
                .map_or(
                    Glyph {
                        left: 0,
                        top: 0,
                        w: 0,
                        data: vec![],
                    },
                    |i| Glyph {
                        left: i.placement.left,
                        top: i.placement.top,
                        w: i.placement.width as usize,
                        data: i.data,
                    },
                )
        })
    }
}

/// Splits large pictures between processor cores. `f` gets the number of the first row and the rows.
pub fn bands(px: &mut [u32], w: usize, f: impl Fn(usize, &mut [u32]) + Sync) {
    let rows = px.len() / w.max(1);
    let n = if px.len() < 1 << 18 {
        1
    } else {
        thread::available_parallelism().map_or(1, |n| n.get()).min(4)
    };
    if n == 1 || rows < n {
        return f(0, px);
    }
    let step = rows.div_ceil(n);
    thread::scope(|s| {
        for (i, part) in px.chunks_mut(step * w).enumerate() {
            let f = &f;
            s.spawn(move || f(i * step, part));
        }
    });
}

pub struct Canvas<'a> {
    pub px: &'a mut [u32],
    pub w: usize,
    pub h: usize,
    pub s: f32,
    pub ox: f32,
    pub oy: f32,
    pub opacity: f32,
    pub clip: Option<Rect>,
    pub ty: &'a mut Type,
}

impl<'a> Canvas<'a> {
    pub fn new(px: &'a mut [u32], w: usize, h: usize, s: f32, ox: f32, oy: f32, ty: &'a mut Type) -> Self {
        Self {
            px,
            w,
            h,
            s,
            ox,
            oy,
            opacity: 1.,
            clip: None,
            ty,
        }
    }

    pub fn fit(px: &'a mut [u32], w: usize, h: usize, lw: f32, lh: f32, ty: &'a mut Type) -> Self {
        let s = (w as f32 / lw).min(h as f32 / lh);
        Self::new(
            px,
            w,
            h,
            s,
            ((w as f32 - lw * s) / 2.).round(),
            ((h as f32 - lh * s) / 2.).round(),
            ty,
        )
    }

    /// The same picture, drawn on another surface of the same size.
    pub fn onto<'b>(&'b mut self, px: &'b mut [u32]) -> Canvas<'b> {
        Canvas {
            px,
            w: self.w,
            h: self.h,
            s: self.s,
            ox: self.ox,
            oy: self.oy,
            opacity: 1.,
            clip: None,
            ty: self.ty,
        }
    }

    pub fn to_px(&self, x: f32, y: f32) -> (f32, f32) {
        (self.ox + x * self.s, self.oy + y * self.s)
    }

    pub fn within<R>(&mut self, r: Rect, f: impl FnOnce(&mut Self) -> R) -> R {
        let old = self.clip;
        self.clip = Some(old.map_or(r, |o| o.meet(r)));
        let out = f(self);
        self.clip = old;
        out
    }

    pub fn faded<R>(&mut self, a: f32, f: impl FnOnce(&mut Self) -> R) -> R {
        let old = self.opacity;
        self.opacity *= a.clamp(0., 1.);
        let out = f(self);
        self.opacity = old;
        out
    }

    /// Everything `f` draws grows out of the point `(x, y)`.
    pub fn zoomed<R>(&mut self, k: f32, x: f32, y: f32, f: impl FnOnce(&mut Self) -> R) -> R {
        let old = (self.s, self.ox, self.oy, self.clip);
        let at = self.to_px(x, y);
        self.s *= k;
        (self.ox, self.oy) = (at.0 - x * self.s, at.1 - y * self.s);
        self.clip = self
            .clip
            .map(|r| rect(x + (r.x - x) / k, y + (r.y - y) / k, r.w / k, r.h / k));
        let out = f(self);
        (self.s, self.ox, self.oy, self.clip) = old;
        out
    }

    fn clip_px(&self) -> (f32, f32, f32, f32) {
        match self.clip {
            None => (0., 0., self.w as f32, self.h as f32),
            Some(c) => {
                let (a, b) = (self.to_px(c.x, c.y), self.to_px(c.x + c.w, c.y + c.h));
                (a.0, a.1, b.0, b.1)
            }
        }
    }

    fn area(&self, r: Rect) -> (usize, usize, usize, usize) {
        let ((x0, y0), (x1, y1), clip) = (self.to_px(r.x, r.y), self.to_px(r.x + r.w, r.y + r.h), self.clip_px());
        let (xa, xb) = (
            (x0 - 1.).max(clip.0).max(0.) as usize,
            ((x1 + 2.).min(clip.2 + 1.).max(0.) as usize).min(self.w),
        );
        let (ya, yb) = (
            (y0 - 1.).max(clip.1).max(0.) as usize,
            ((y1 + 2.).min(clip.3 + 1.).max(0.) as usize).min(self.h),
        );
        (xa, xb, ya, yb)
    }

    /// Calls `f` with every pixel in `r`, its position and how much of it the clip leaves over.
    fn each(&mut self, r: Rect, f: impl Fn(&mut u32, f32, f32, f32) + Sync) {
        let ((xa, xb, ya, yb), clip, w) = (self.area(r), self.clip_px(), self.w);
        if xa >= xb || ya >= yb {
            return;
        }
        let rows = |from: usize, px: &mut [u32]| {
            for (k, row) in px.chunks_exact_mut(w).enumerate() {
                let y = (ya + from + k) as f32;
                let cy = edge(y, clip.1, clip.3);
                if cy <= 0.003 {
                    continue;
                }
                for (dx, px) in row[xa..xb].iter_mut().enumerate() {
                    let x = (xa + dx) as f32;
                    let cx = if dx < 2 || dx + 3 > xb - xa {
                        edge(x, clip.0, clip.2)
                    } else {
                        1.
                    };
                    f(px, x + 0.5, y + 0.5, cy * cx);
                }
            }
        };
        let px = &mut self.px[ya * w..yb * w];
        if (xb - xa) * (yb - ya) < 1 << 19 {
            rows(0, px)
        } else {
            bands(px, w, rows)
        }
    }

    fn shape(&self, r: Rect, radius: f32) -> impl Fn(f32, f32) -> f32 + Sync + use<> {
        let (cx, cy) = self.to_px(r.x + r.w / 2., r.y + r.h / 2.);
        let rad = radius.min(r.w / 2.).min(r.h / 2.) * self.s;
        let (hw, hh) = (r.w / 2. * self.s - rad, r.h / 2. * self.s - rad);
        move |x, y| {
            let (qx, qy) = ((x - cx).abs() - hw, (y - cy).abs() - hh);
            (if qx > 0. && qy > 0. {
                (qx * qx + qy * qy).sqrt()
            } else {
                qx.max(qy)
            }) - rad
        }
    }

    fn fill(&mut self, r: Rect, c: Rgb, a: f32, d: impl Fn(f32, f32) -> f32 + Sync) {
        let a = a * self.opacity;
        if a <= 0.003 {
            return;
        }
        self.each(r, |px, x, y, k| over(px, c, (0.5 - d(x, y)).clamp(0., 1.) * k * a));
    }

    pub fn round(&mut self, r: Rect, radius: f32, c: Rgb, a: f32) {
        let d = self.shape(r, radius);
        self.fill(r, c, a, d);
    }

    pub fn ring(&mut self, r: Rect, radius: f32, width: f32, c: Rgb, a: f32) {
        let (d, w) = (self.shape(r, radius), width * self.s);
        self.fill(r, c, a, |x, y| {
            let d = d(x, y);
            d.max(-d - w)
        });
    }

    /// A soft shadow of `r`, `blur` wide and `down` lower.
    pub fn shadow(&mut self, r: Rect, radius: f32, blur: f32, down: f32, a: f32) {
        let a = a * self.opacity;
        if a <= 0.003 {
            return;
        }
        let r = Rect { y: r.y + down, ..r };
        let (d, b) = (self.shape(r, radius), blur * self.s);
        self.each(r.grow(blur), |px, x, y, k| {
            let t = (0.5 - d(x, y) / (2. * b)).clamp(0., 1.);
            over(px, [0.; 3], t * t * (3. - 2. * t) * k * a);
        });
    }

    /// Shows a part of `from`, a picture as large as this one, in a rounded shape.
    pub fn window(&mut self, r: Rect, radius: f32, from: &[u32], a: f32) {
        let a = a * self.opacity;
        if a <= 0.003 {
            return;
        }
        let (d, w) = (self.shape(r, radius), self.w);
        let ((x0, y0), (x1, y1), clip) = (self.to_px(r.x, r.y), self.to_px(r.x + r.w, r.y + r.h), self.clip_px());
        let rad = radius * self.s + 1.;
        let across = (
            (x0.max(clip.0) + 1.).ceil().max(0.) as usize,
            (x1.min(clip.2) - 1.).floor().clamp(0., w as f32) as usize,
        );
        let down = (
            (y0 + rad).max(clip.1 + 1.).ceil().max(0.) as usize,
            (y1 - rad).min(clip.3 - 1.).floor().clamp(0., self.h as f32) as usize,
        );
        let plain = a >= 0.997 && across.0 < across.1 && down.0 < down.1;
        if plain {
            for y in down.0..down.1 {
                self.px[y * w + across.0..y * w + across.1].copy_from_slice(&from[y * w + across.0..y * w + across.1]);
            }
        }
        self.each(r, |px, x, y, k| {
            if plain && (down.0..down.1).contains(&(y as usize)) && (across.0..across.1).contains(&(x as usize)) {
                return;
            }
            let q = (0.5 - d(x, y)).clamp(0., 1.) * k * a;
            let v = from[y as usize * w + x as usize];
            if q >= 0.997 { *px = v } else { over(px, hex(v), q) }
        });
    }

    /// Like `window`, for a card on its way in. `eye` is the point it comes from, `r` the place it lands in.
    pub fn fly(&mut self, r: Rect, radius: f32, from: &[u32], p: Pose, eye: (f32, f32)) {
        const FAR: f32 = 1300.;
        let (s, w, h) = (self.s, self.w, self.h);
        let (sin, cos) = p.turn.sin_cos();
        let b = r.x - eye.0 + p.left;
        let (ex, ey) = self.to_px(eye.0, eye.1);
        let columns: Vec<(f32, f32)> = (0..w)
            .map(|x| {
                let a = (x as f32 + 0.5 - ex) / s / FAR;
                let below = cos - a * sin;
                if below < 0.02 {
                    return (-9., 0.);
                }
                let u = (a * (FAR - p.near) - b) / below;
                (u, (FAR - p.near + u * sin) / FAR)
            })
            .collect();
        let (mut xa, mut xb) = (w, 0);
        for (x, &(u, back)) in columns.iter().enumerate() {
            if u > -1. && u < r.w + 1. && back > 0.05 {
                (xa, xb) = (xa.min(x), x + 1);
            }
        }
        if xa >= xb {
            return;
        }
        let (x0, y0) = self.to_px(r.x, r.y);
        let rad = radius * s;
        let (hw, hh) = (r.w / 2. * s - rad, r.h / 2. * s - rad);
        let opacity = self.opacity;
        bands(self.px, w, |first, part| {
            for (k, row) in part.chunks_exact_mut(w).enumerate() {
                let y = (first + k) as f32 + 0.5;
                for x in xa..xb {
                    let (u, back) = columns[x];
                    let v = ((y - ey) / s * back + eye.1 - r.y) * s;
                    let u = u * s;
                    let (qx, qy) = ((u - hw - rad).abs() - hw, (v - hh - rad).abs() - hh);
                    let d = (if qx > 0. && qy > 0. {
                        (qx * qx + qy * qy).sqrt()
                    } else {
                        qx.max(qy)
                    }) - rad;
                    if d >= 0.5 {
                        continue;
                    }
                    let (tx, ty) = (
                        (x0 + u - 0.5).clamp(0., w as f32 - 1.01),
                        (y0 + v - 0.5).clamp(0., h as f32 - 1.01),
                    );
                    let (ix, iy) = (tx as usize, ty as usize);
                    let (fx, fy) = (tx - ix as f32, ty - iy as f32);
                    let at = iy * w + ix;
                    let (a, b, c, e) = (
                        hex(from[at]),
                        hex(from[at + 1]),
                        hex(from[at + w]),
                        hex(from[at + w + 1]),
                    );
                    let col =
                        [0, 1, 2].map(|i| (a[i] + (b[i] - a[i]) * fx) * (1. - fy) + (c[i] + (e[i] - c[i]) * fx) * fy);
                    over(&mut row[x], col, (0.5 - d).min(1.) * opacity);
                }
            }
        });
    }

    /// A small picture in a rounded square. `grey` takes its colours away.
    pub fn picture(&mut self, r: Rect, radius: f32, from: &Picture, a: f32, grey: f32) {
        let a = a * self.opacity;
        if a <= 0.003 || r.w <= 0. || from.side == 0 {
            return;
        }
        let (d, (x0, y0), n) = (self.shape(r, radius), self.to_px(r.x, r.y), from.side);
        let k = n as f32 / (r.w * self.s);
        let span = |at: f32| {
            let (from, to) = ((at - 0.5) * k, (at + 0.5) * k);
            let from = (from.max(0.).round() as usize).min(n - 1);
            (from, (to.max(0.).round() as usize).clamp(from + 1, n))
        };
        self.each(r, |px, x, y, clip| {
            let q = (0.5 - d(x, y)).clamp(0., 1.) * clip * a;
            if q <= 0. {
                return;
            }
            let ((xa, xb), (ya, yb)) = (span(x - x0), span(y - y0));
            let (mut sum, mut solid) = ([0f32; 3], 0.);
            for v in (ya..yb).flat_map(|y| &from.px[y * n + xa..y * n + xb]) {
                let (c, a) = (hex(*v & 0xffffff), (v >> 24) as f32 / 255.);
                solid += a;
                for (s, c) in sum.iter_mut().zip(c) {
                    *s += c * a;
                }
            }
            if solid > 0. {
                let c = sum.map(|s| s / solid);
                let plain = c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11;
                over(px, mix(c, [plain; 3], grey), q * solid / ((xb - xa) * (yb - ya)) as f32);
            }
        });
    }

    pub fn dot(&mut self, x: f32, y: f32, r: f32, c: Rgb, a: f32) {
        self.spot(x, y, r, c, a, over);
    }

    pub fn spark(&mut self, x: f32, y: f32, r: f32, c: Rgb, a: f32) {
        self.spot(x, y, r, c, a, light);
    }

    #[inline(always)]
    fn spot(&mut self, x: f32, y: f32, r: f32, c: Rgb, a: f32, blend: impl Fn(&mut u32, Rgb, f32)) {
        let (a, (x, y), r, clip) = ((a * self.opacity).min(1.), self.to_px(x, y), r * self.s, self.clip_px());
        if a <= 0.003 || r <= 0. {
            return;
        }
        let (xa, xb) = (
            (x - r - 0.5).max(clip.0).max(0.) as usize,
            ((x + r + 1.5).min(clip.2).max(0.) as usize).min(self.w),
        );
        let (ya, yb) = (
            (y - r - 0.5).max(clip.1).max(0.) as usize,
            ((y + r + 1.5).min(clip.3).max(0.) as usize).min(self.h),
        );
        // Specks smaller than a pixel get fainter instead of smaller.
        let (r, a) = if r < 0.6 { (0.6, a * (r / 0.6).powi(2)) } else { (r, a) };
        for py in ya..yb {
            let dy = py as f32 + 0.5 - y;
            for px in xa..xb {
                let dx = px as f32 + 0.5 - x;
                let q = r + 0.5 - (dx * dx + dy * dy).sqrt();
                if q > 0. {
                    blend(&mut self.px[py * self.w + px], c, q.min(1.) * a);
                }
            }
        }
    }

    /// A round light that fades out: strong in the middle, a third of it at 35 %, nothing at the edge.
    pub fn glow(&mut self, x: f32, y: f32, r: f32, c: Rgb, a: f32) {
        let ((cx, cy), inv, a) = (self.to_px(x, y), 1. / (r * self.s), a * self.opacity);
        if a <= 0.003 {
            return;
        }
        self.each(rect(x - r, y - r, 2. * r, 2. * r), |px, x, y, k| {
            let d = (x - cx).hypot(y - cy) * inv;
            let q = if d < 0.35 {
                1. - d * 1.9048
            } else {
                ((1. - d) * 0.5128).max(0.)
            };
            over(px, c, (q * a + noise(x, y) * (q > 0.) as u8 as f32) * k);
        });
    }

    pub fn stroke(&mut self, a: (f32, f32), b: (f32, f32), w: f32, c: Rgb, alpha: f32) {
        let r = rect(
            a.0.min(b.0) - w,
            a.1.min(b.1) - w,
            (a.0 - b.0).abs() + 2. * w,
            (a.1 - b.1).abs() + 2. * w,
        );
        let (a, b, hw) = (self.to_px(a.0, a.1), self.to_px(b.0, b.1), w * self.s / 2.);
        let (vx, vy) = (b.0 - a.0, b.1 - a.1);
        let inv = 1. / (vx * vx + vy * vy).max(1e-6);
        self.fill(r, c, alpha, move |x, y| {
            let t = (((x - a.0) * vx + (y - a.1) * vy) * inv).clamp(0., 1.);
            (x - a.0 - vx * t).hypot(y - a.1 - vy * t) - hw
        });
    }

    /// A line through all `points`, without darker joints.
    pub fn path(&mut self, points: &[(f32, f32)], w: f32, c: Rgb, alpha: f32) {
        let (mut lo, mut hi) = ((f32::MAX, f32::MAX), (f32::MIN, f32::MIN));
        for p in points {
            lo = (lo.0.min(p.0), lo.1.min(p.1));
            hi = (hi.0.max(p.0), hi.1.max(p.1));
        }
        let px: Vec<_> = points.iter().map(|p| self.to_px(p.0, p.1)).collect();
        let hw = w * self.s / 2.;
        self.fill(
            rect(lo.0 - w, lo.1 - w, hi.0 - lo.0 + 2. * w, hi.1 - lo.1 + 2. * w),
            c,
            alpha,
            move |x, y| {
                let mut best = f32::MAX;
                for k in px.windows(2) {
                    let (vx, vy) = (k[1].0 - k[0].0, k[1].1 - k[0].1);
                    let t = (((x - k[0].0) * vx + (y - k[0].1) * vy) / (vx * vx + vy * vy).max(1e-6)).clamp(0., 1.);
                    let (dx, dy) = (x - k[0].0 - vx * t, y - k[0].1 - vy * t);
                    best = best.min(dx * dx + dy * dy);
                }
                best.sqrt() - hw
            },
        );
    }

    pub fn width(&mut self, text: &str, f: Face) -> f32 {
        self.ty.width(text, f)
    }

    pub fn text(&mut self, text: &str, x: f32, base: f32, f: Face, c: Rgb, a: f32) -> f32 {
        let a = a * self.opacity;
        let line = self.ty.line(text, f);
        let wide = (line.1 + line.0.len() as f32 * f.track) * f.size;
        if a <= 0.003 {
            return wide;
        }
        let (px, (x0, y0), clip) = (f.size * self.s, self.to_px(x, base), self.clip_px());
        let fy = (y0 * 4.).round() as i32;
        let (x_lo, x_hi) = (
            clip.0.floor().max(0.) as i32,
            clip.2.ceil().min(self.w as f32).max(0.) as i32,
        );
        let (fy_q, fy_r, scale_a) = (fy.div_euclid(4), fy.rem_euclid(4) as u8, a / 255.);
        for (n, &(id, gx)) in line.0.iter().enumerate() {
            let fx = ((x0 + (gx + n as f32 * f.track) * px) * 4.).round() as i32;
            let g = self
                .ty
                .glyph((id, (px * 16.).round() as u32, f.weight, fx.rem_euclid(4) as u8, fy_r));
            if g.w == 0 {
                continue;
            }
            let (left, top) = (fx.div_euclid(4) + g.left, fy_q - g.top);
            let (i0, i1) = (
                (x_lo - left).max(0) as usize,
                (x_hi - left).clamp(0, g.w as i32) as usize,
            );
            if i0 >= i1 {
                continue;
            }
            for (j, row) in g.data.chunks_exact(g.w).enumerate() {
                let y = top + j as i32;
                if y < 0 || y >= self.h as i32 {
                    continue;
                }
                let cy = edge(y as f32, clip.1, clip.3) * scale_a;
                if cy <= 0. {
                    continue;
                }
                let dst = &mut self.px[y as usize * self.w + (left + i0 as i32) as usize..];
                for (dx, &m) in row[i0..i1].iter().enumerate() {
                    if m > 0 {
                        over(&mut dst[dx], c, m as f32 * cy);
                    }
                }
            }
        }
        wide
    }
}

#[inline(always)]
fn edge(y: f32, top: f32, bottom: f32) -> f32 {
    (y + 1. - top).clamp(0., 1.) * (bottom - y).clamp(0., 1.)
}

#[inline(always)]
fn noise(x: f32, y: f32) -> f32 {
    ((52.982_92 * (0.067_110_56 * x + 0.005_837_15 * y).fract()).fract() - 0.5) * 0.006
}
