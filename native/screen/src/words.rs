use crate::{
    canvas::{Canvas, Face, Rgb, Type},
    motion::{bounce, ease},
};

/// Text in which `*…*` stands out and `~…~` warns. `\n` starts a line, a hard space keeps words together.
#[derive(Default)]
pub struct Words {
    key: String,
    text: String,
    old: String,
    t: f32,
}

#[derive(Clone, Copy)]
pub struct Tint {
    pub ink: Rgb,
    pub alert: Rgb,
    pub quiet: f32,
}

const OUT: f32 = 0.12;
const IN: f32 = 0.09;

impl Words {
    /// The text appears anew when `key` changes. Otherwise it just changes, like a number that follows a hand.
    pub fn set(&mut self, key: &str, text: impl Into<String>) {
        let text = text.into();
        if self.key != key {
            self.old = std::mem::replace(&mut self.text, text);
            self.key = key.into();
            self.t = 0.;
        } else if self.text != text {
            self.text = text;
        }
    }

    pub fn say(&mut self, text: impl Into<String>) {
        let text = text.into();
        self.set(&text.clone(), text);
    }

    pub fn now(text: &str) -> Self {
        Self {
            key: text.into(),
            text: text.into(),
            old: String::new(),
            t: 9.,
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn step(&mut self, dt: f32) {
        self.t += dt;
    }

    pub fn moving(&self) -> bool {
        self.t < 1.4
    }

    pub fn settle(&mut self) {
        self.t = 9.;
    }

    /// Draws up from `y` when `low`, else down from it.
    #[allow(clippy::too_many_arguments)]
    pub fn draw(&self, c: &mut Canvas, x: f32, y: f32, width: f32, f: Face, step: f32, low: bool, tint: Tint) {
        if self.t < OUT && !self.old.is_empty() {
            let k = ease(self.t / OUT);
            c.faded(1. - k, |c| {
                block(c, &self.old, x, y - 8. * k, width, f, step, low, tint)
            });
        }
        let k = bounce(self.t - IN);
        if self.t > IN {
            c.faded(k, |c| {
                block(c, &self.text, x, y + 14. * (1. - k), width, f, step, low, tint)
            });
        }
    }
}

type Run = (String, char);

fn lines(ty: &mut Type, text: &str, width: f32, f: Face) -> Vec<Vec<Run>> {
    let mut out = vec![];
    let mut kind = ' ';
    for line in text.split('\n') {
        let (mut row, mut at): (Vec<Run>, f32) = (vec![], 0.);
        for word in line.split_inclusive(' ') {
            let mut runs: Vec<Run> = vec![(String::new(), kind)];
            for ch in word.chars() {
                match ch {
                    '*' | '~' => {
                        kind = if kind == ch { ' ' } else { ch };
                        runs.push((String::new(), kind));
                    }
                    ch => runs.last_mut().unwrap().0.push(ch),
                }
            }
            runs.retain(|r| !r.0.is_empty());
            let wide: f32 = runs.iter().map(|r| ty.width(&r.0, f)).sum();
            let bare: f32 = runs.iter().map(|r| ty.width(r.0.trim_end_matches(' '), f)).sum();
            if at > 0. && at + bare > width {
                out.push(std::mem::take(&mut row));
                at = 0.;
            }
            at += wide;
            for r in runs {
                match row.last_mut() {
                    Some(l) if l.1 == r.1 => l.0.push_str(&r.0),
                    _ => row.push(r),
                }
            }
        }
        out.push(row);
    }
    out
}

/// Returns where the text ends: its last line's right edge and the height of all lines.
#[allow(clippy::too_many_arguments)]
pub fn block(
    c: &mut Canvas,
    text: &str,
    x: f32,
    y: f32,
    width: f32,
    f: Face,
    step: f32,
    low: bool,
    tint: Tint,
) -> (f32, f32) {
    let rows = lines(c.ty, text, width, f);
    let high = rows.len() as f32 * step;
    let top = if low { y - high } else { y };
    let mut end = x;
    for (i, row) in rows.iter().enumerate() {
        let base = f.base(top + i as f32 * step, step);
        end = x;
        for (s, kind) in row {
            let (col, a) = match kind {
                '*' => (tint.ink, 1.),
                '~' => (tint.alert, 1.),
                _ => (tint.ink, tint.quiet),
            };
            end += c.text(s, end, base, f, col, a);
        }
    }
    (end, high)
}
