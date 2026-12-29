#[derive(Clone, Copy, Debug)]
pub struct Spring {
    pub x: f32,
    pub v: f32,
    pub to: f32,
    k: f32,
    d: f32,
}

impl Spring {
    /// Stiffness and friction, both per second.
    pub const fn new(x: f32, k: f32, d: f32) -> Self {
        Self { x, v: 0., to: x, k, d }
    }

    pub fn step(&mut self, dt: f32) {
        self.v += ((self.to - self.x) * self.k - self.v * self.d) * dt;
        self.x += self.v * dt;
    }

    pub fn snap(&mut self) {
        self.x = self.to;
        self.v = 0.;
    }

    pub fn set(&mut self, x: f32) {
        self.to = x;
        self.snap();
    }

    pub fn resting(&self) -> bool {
        let e = 0.0008 * (1. + self.to.abs());
        (self.x - self.to).abs() < e && self.v.abs() < e * 8.
    }
}

pub fn unit(t: f32) -> f32 {
    t.clamp(0., 1.)
}

pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

pub fn ease(t: f32) -> f32 {
    let t = unit(t);
    t * t * (3. - 2. * t)
}

pub fn smooth(t: f32) -> f32 {
    let t = unit(t);
    t * t * t * (t * (t * 6. - 15.) + 10.)
}

/// Seconds since the start, for things that land with a small bounce. Ends at 1.
pub fn bounce(t: f32) -> f32 {
    if t <= 0. {
        return 0.;
    }
    if t > 1.3 {
        return 1.;
    }
    let (z, w) = (0.66, 11.);
    let d = 8.2638;
    1. - (-z * w * t).exp() * ((d * t).cos() + z * w / d * (d * t).sin())
}

/// Where a card is on its way in, `t` seconds after it set off.
#[derive(Clone, Copy)]
pub struct Pose {
    pub left: f32,
    pub near: f32,
    pub turn: f32,
}

pub const SWOOP: f32 = 1.9 / 1.4;

pub fn swoop(t: f32, from: f32) -> Option<Pose> {
    let t = t.max(0.) * 1.4;
    (t < 1.9).then(|| Pose {
        left: from * (-4.7 * t).exp() * (1. + 0.9 * t),
        near: 230. * (-4.2 * t).exp(),
        turn: (-74. * (-4.3 * t).exp() * ((4.7 * t).cos() + 0.55 * (4.7 * t).sin())).to_radians(),
    })
}

/// How far text still trails behind its card, and how visible it is.
pub fn trail(t: f32, far: f32) -> (f32, f32) {
    let t = t.max(0.) * 1.4;
    if t >= 1.5 {
        return (0., 1.);
    }
    (
        far * (-4.6 * t).exp() * ((3.4 * t).cos() + 0.7 * (3.4 * t).sin()),
        unit(t / 0.16),
    )
}

pub struct Rng(pub u32);

impl Rng {
    pub fn f(&mut self) -> f32 {
        self.0 = (self.0 as u64 * 16807 % 2147483647) as u32;
        (self.0 as f64 / 2147483647.) as f32
    }

    pub fn gauss(&mut self) -> f32 {
        let (a, b) = (self.f(), self.f());
        (-2. * (a + 1e-9).ln()).sqrt() * (std::f32::consts::TAU * b).cos()
    }
}
