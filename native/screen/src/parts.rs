use crate::{
    canvas::{Canvas, Face, Rect, Rgb, face, hex, over, rect},
    galaxy::arm,
    look::{DARK, Look, PALE, Wall},
    motion::{Pose, lerp, unit},
};
use std::sync::OnceLock;

pub const WINDOWS: Rgb = hex(0x4b8cf5);

pub fn logo(c: &mut Canvas, x: f32, y: f32, size: f32, col: Rgb, a: f32) {
    static ARMS: OnceLock<[Vec<(f32, f32)>; 3]> = OnceLock::new();
    let arms = ARMS.get_or_init(|| {
        [0f32, 120., 240.].map(|d| {
            let (s, k) = d.to_radians().sin_cos();
            arm(26)
                .iter()
                .map(|p| ((p.0 - 32.) * k - (p.1 - 32.) * s, (p.0 - 32.) * s + (p.1 - 32.) * k))
                .collect()
        })
    });
    let q = size / 64.;
    for line in arms {
        let line: Vec<_> = line.iter().map(|p| (x + p.0 * q, y + p.1 * q)).collect();
        c.path(&line, 3.6 * q, col, a);
    }
    c.dot(x, y, 3.2 * q, col, a);
}

/// Four panes in a square. `full` says how much of each is there.
pub fn windows(c: &mut Canvas, x: f32, y: f32, size: f32, full: Option<[f32; 4]>, a: f32) {
    let (pane, gap) = (size * 20. / 43., size * 23. / 43.);
    for i in 0..4 {
        let r = rect(x + (i % 2) as f32 * gap, y + (i / 2) as f32 * gap, pane, pane);
        let k = full.map_or(1., |f| f[i]);
        if full.is_some() {
            c.round(r, pane * 0.225, WINDOWS, 0.18 * a);
        }
        if k > 0. {
            c.round(r.scaled(k), pane * 0.225 * k, WINDOWS, a);
        }
    }
}

pub fn drive(c: &mut Canvas, x: f32, y: f32, size: f32) {
    let q = size / 42.;
    let r = |a: f32, b: f32, w: f32, h: f32| rect(x + a * q, y + b * q, w * q, h * q);
    c.round(r(0., 0., 32., 42.), 5. * q, hex(0xaebfce), 1.);
    c.round(r(4., 4., 24., 25.), 2.5 * q, hex(0x1769c0), 1.);
    for (w, at) in [(14.6, 11.), (9.6, 16.)] {
        c.round(r(7., at - 1.3, w, 2.6), 1.3 * q, [255.; 3], 1.);
    }
    let p = |a: f32, b: f32| (x + a * q, y + b * q);
    c.path(
        &[p(7., 38.), p(7., 34.5), p(25., 34.5), p(25., 38.)],
        2.6 * q,
        hex(0x5b6d7c),
        1.,
    );
}

pub fn server(c: &mut Canvas, x: f32, y: f32, size: f32, a: f32) {
    let q = size / 48.;
    let r = |a: f32, b: f32, w: f32, h: f32| rect(x + a * q, y + b * q, w * q, h * q);
    let dark = hex(0x2a5fc2);
    c.round(r(9., 31., 30., 5.), 1.5 * q, dark, a);
    c.round(r(3., 15., 42., 18.), 6. * q, WINDOWS, a);
    for at in [9., 16.] {
        c.round(r(at, 22., 4., 6.), 1.4 * q, dark, a);
    }
    c.dot(x + 24.5 * q, y + 25. * q, 1.8 * q, dark, a);
    c.dot(x + 37.5 * q, y + 25. * q, 2.2 * q, hex(0xb0cfff), a);
}

pub fn eye(c: &mut Canvas, x: f32, y: f32, size: f32, shut: f32, col: Rgb, a: f32) {
    static LID: OnceLock<Vec<(f32, f32)>> = OnceLock::new();
    let lid = LID.get_or_init(|| {
        let half: Vec<_> = (0..=20)
            .map(|i| {
                let t = i as f32 / 20.;
                (lerp(-9., 9., t), -6. * (std::f32::consts::PI * t).sin().powf(0.8))
            })
            .collect();
        half.iter()
            .copied()
            .chain(half.iter().rev().map(|p| (p.0, -p.1)))
            .collect()
    });
    let q = size / 24.;
    let line: Vec<_> = lid.iter().map(|p| (x + p.0 * q, y + p.1 * q)).collect();
    c.path(&line, 1.9 * q, col, a);
    c.ring(
        rect(x - 2.95 * q, y - 2.95 * q, 5.9 * q, 5.9 * q),
        3. * q,
        1.9 * q,
        col,
        a,
    );
    if shut > 0. {
        let k = lerp(-8., 8., unit(shut)) * q;
        c.stroke((x - 8. * q, y - 8. * q), (x + k, y + k), 1.9 * q, col, a);
    }
}

pub fn tick(c: &mut Canvas, x: f32, y: f32, size: f32, col: Rgb, a: f32) {
    let q = size / 24.;
    c.path(
        &[(x - 7. * q, y), (x - 2. * q, y + 5. * q), (x + 8. * q, y - 5. * q)],
        3. * q,
        col,
        a,
    );
}

/// A key as on a keyboard. `down` is how far it is pressed.
pub fn key(c: &mut Canvas, r: Rect, text: &str, f: Face, look: &Look, down: f32) {
    let radius = (r.h * 0.286).min(16.);
    let deep = r.h * 0.071;
    c.round(Rect { h: r.h + deep, ..r }, radius, PALE, 0.12 * (1. - down));
    let r = Rect {
        y: r.y + deep * down,
        ..r
    };
    c.round(r, radius, if look.light { [255.; 3] } else { hex(0x20292b) }, 1.);
    c.ring(r, radius, 1., PALE, 0.13);
    let w = c.width(text, f);
    let base = f.base(r.y, r.h);
    c.text(text, r.x + (r.w - w) / 2., base, f, look.ink, 1.);
}

/// The squares of a QR code, `size` wide on a white tile with a quiet edge of two squares.
pub fn code(c: &mut Canvas, r: Rect, code: &qrcodegen::QrCode, a: f32) {
    c.round(r, 18. * r.w / 244., [255.; 3], a);
    let n = code.size();
    let (x0, y0) = c.to_px(r.x, r.y);
    let q = r.w * c.s / (n + 4) as f32;
    let at = |k: i32, o: f32| (o + (k + 2) as f32 * q).round().max(0.) as usize;
    for y in 0..n {
        for x in (0..n).filter(|&x| code.get_module(x, y)) {
            for py in at(y, y0)..at(y + 1, y0).min(c.h) {
                for px in at(x, x0)..at(x + 1, x0).min(c.w) {
                    over(&mut c.px[py * c.w + px], hex(0x0d1a16), a * c.opacity);
                }
            }
        }
    }
}

/// A card of dark or light glass. While it flies in, `draw` paints a picture of it that is then turned in space.
#[allow(clippy::too_many_arguments)]
pub fn card(
    c: &mut Canvas,
    wall: &Wall,
    look: &Look,
    r: Rect,
    radius: f32,
    fly: Option<(Pose, (f32, f32), &mut Vec<u32>)>,
    draw: impl FnOnce(&mut Canvas),
) {
    if r.w < 1. {
        return;
    }
    let full = |c: &mut Canvas| {
        c.window(r, radius, &wall.glass, 1.);
        c.ring(r, radius, 1., [255.; 3], look.edge);
        c.within(r, draw);
    };
    match fly {
        None => full(c),
        Some((pose, eye, sheet)) => {
            sheet.resize(c.px.len(), 0);
            full(&mut c.onto(sheet));
            c.fly(r, radius, sheet, pose, eye);
        }
    }
}

pub const LABEL: Face = face(16., 680, 0.);

/// A button label's colour on the accent and on glass.
pub fn label(main: bool) -> Rgb {
    if main { DARK } else { PALE }
}
