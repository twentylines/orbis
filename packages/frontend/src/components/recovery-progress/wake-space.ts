import type { WakeState } from './wake-button';

type Rgb = [number, number, number];
type Program = {
  use: () => void;
  set: (name: string, ...value: number[]) => void;
  list: (name: string, value: Float32Array) => void;
  drop: () => void;
};

const common = `#version 300 es
precision highp float;
uniform vec2 size, focus;
uniform vec3 light, tint;
uniform vec4 words;
uniform vec4 eye;
uniform float ratio, unit, time;
float quiet(vec2 p) {
  vec2 d = (p - words.xy) / (words.zw + vec2(70., 34.));
  return mix(.22, 1., smoothstep(.45, 1.25, length(d)));
}`;

const flat = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.); }`;

const scene = `${common}
uniform sampler2D grain;
uniform vec4 show, wave, planets[3];
uniform vec3 suns[3];
uniform vec2 orbits[3];
uniform float gaps;
out vec4 colour;

vec4 turn(float around, float along, float shift, float lod) {
  return textureLod(grain, vec2(around, along + shift), lod);
}
void world(inout vec3 c, inout float a, vec2 p, bool near) {
  for (int i = 0; i < 3; i++) {
    vec4 b = planets[i];
    if (b.z < .4 || (b.w > 0.) != near) continue;
    vec2 d = (p - b.xy) / b.z;
    float r = length(d), edge = 1.1 / (b.z * ratio);
    if (r > 2.4) continue;
    vec3 n = vec3(d, sqrt(max(0., 1. - r * r)));
    float day = dot(n, suns[i]);
    float bands = texture(grain, vec2(.13 * n.x + float(i) * .31, n.y * .34 + n.x * .05)).r;
    vec3 ground = mix(tint, light, .25 + .6 * bands) * (.5 + .55 * bands);
    float rim = pow(1. - n.z, 2.6);
    vec3 face = ground * (smoothstep(-.12, 1., day) * 1.5 + .09 + .16 * rim) + light * rim * smoothstep(-.15, .75, day);
    float whole = 1. - smoothstep(1. - edge, 1. + edge, r);
    float air = exp(-max(r - 1., 0.) * 7.) * smoothstep(-.3, 1., dot(vec3(d / max(r, .001), 0.), suns[i])) * .3;
    float on = abs(b.w);
    c = mix(c, face, whole * on) + light * air * (1. - whole) * on;
    a = max(a, whole * on);
  }
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y * ratio - gl_FragCoord.y) / ratio;
  vec2 q = p - focus;
  float d = length(q);
  float way = atan(q.y, q.x) / 6.2831853;
  vec3 c = vec3(0.);
  float a = 0.;

  if (wave.w > .002) {
    vec2 far_ = q / max(size.x, size.y);
    mat2 lean = mat2(.9, -.436, .436, .9);
    vec2 v = lean * far_ * (1. - .0012 * time) + vec2(time * .0011, 0.);
    float cloud = textureLod(grain, v * vec2(.62, 1.05) + .3, 2.).r * .65 + textureLod(grain, v * vec2(1.3, 2.3) + .7, 2.).g * .35;
    float hole = textureLod(grain, v * vec2(.9, 1.7) + .15, 2.).b;
    float mist = smoothstep(.42, .9, cloud) * (1. - .75 * smoothstep(.4, .8, hole));
    c += tint * mix(.6, 1., cloud) * mist * wave.w * (.35 + .65 * exp(-dot(far_, far_) * 7.));
  }
  if (show.z > .002) {
    float cr = cos(eye.y), sr = sin(eye.y);
    vec2 s = vec2(cr * q.x + sr * q.y, cr * q.y - sr * q.x) / unit;
    float sink = eye.x, rise = sqrt(1. - sink * sink), far = 3.6;
    float z = s.y * far / (far * sink + s.y * rise);
    float x = s.x * (far - z * rise) / far;
    float r = length(vec2(x, z));
    float px = max(fwidth(r), .0004);
    if (r < 1.25) {
      float angle = atan(z, x) / 6.2831853;
      float lod = clamp(log2(px * 256. * 1.4) , 0., 7.);
      float spin = .021 * pow(max(r, .1), -1.5);
      float dust = 0., silk = 0.;
      for (int i = 0; i < 2; i++) {
        float phase = fract(time / 26. + .5 * float(i));
        float part = 1. - abs(2. * phase - 1.);
        float u = angle - spin * 26. * (phase - .5) - .012 * time;
        dust += part * turn(u * 2., r * 1.1, .37 * float(i), lod).r;
        silk += part * turn(u * 3., r * 3.7, .61 * float(i), lod + 1.8).g;
      }
      float ring = textureLod(grain, vec2(.21, r * 1.35 + .08), lod).b;
      float hair = textureLod(grain, vec2(.71, r * 4.6), lod + 2.).a;
      float body = smoothstep(.13, .25, r) * (1. - smoothstep(.55, 1.12, r));
      float thick = body * (.16 + .84 * smoothstep(.28, .78, ring * .62 + dust * .48)) * (.55 + .75 * smoothstep(.25, .8, silk)) * (.7 + .5 * hair);
      float trail = 0.;
      for (int i = 0; i < 3; i++) {
        float off = (r - orbits[i].y) / (.024 + .012 * float(i));
        thick *= 1. - gaps * .93 * exp(-off * off);
        float behind = fract(orbits[i].x - angle);
        trail += exp(-pow((r - orbits[i].y) / (px * .75 + .0006), 2.)) * pow(1. - behind, 5.) * .5;
        float shade = abs(fract(angle - orbits[i].x + .5) - .5) * 6.2831853 * r;
        thick *= 1. - .8 * step(orbits[i].y, r) * exp(-pow(shade / .013, 2.)) * exp(-(r - orbits[i].y) * 7.);
      }
      float shine = pow(.31 / max(r, .13), 1.7);
      float side = 1. + .42 * x / max(r, .05) + .2 * z / max(r, .05);
      vec3 hue = mix(tint * tint * 1.25, mix(tint, light, clamp(shine * thick * .9, 0., 1.)), clamp(.2 + shine * .75, 0., 1.));
      float glow = thick * shine * side;
      c += hue * (glow * 1.25 + glow * glow * .55) * show.z;
      c += light * trail * show.w * show.z * (.4 + .6 * gaps);
      a = clamp(thick * .75, 0., .8) * show.z;
    }
  }
  c *= quiet(p);
  world(c, a, p, false);

  if (show.y > .002) {
    float k = d / eye.z;
    float rays = textureLod(grain, vec2(way * 2. + time * .0035, time * .004), 1.5).r * .6
      + textureLod(grain, vec2(way * 5. - time * .002, .5 + time * .003), 1.).g * .4;
    float core = exp(-pow(k * 1.15, 2.2)) * 5.;
    float halo = 1.5 / (1. + pow(k * .5, 2.)) + .3 * exp(-k * .11) * (.3 + 1.3 * rays) + .05 * exp(-k * .03);
    c += (mix(vec3(1.), light, .25) * core + mix(light, tint, smoothstep(1., 12., k)) * halo) * show.y;
  }
  if (show.x > .002) {
    float R = eye.w, k = d / R;
    float rays = textureLod(grain, vec2(way * 2. + .11, .23), 1.).r;
    float fine = textureLod(grain, vec2(way * 7. + .4, .23 + k * .02), 0.).g;
    float reach = 2.1 + 2.6 * (1. - smoothstep(.25, .75, rays));
    float fall = pow(max(k, 1.), -reach - 1.4);
    float plume = fall * (.34 + .5 * rays + .38 * fine * smoothstep(1., 1.5, k));
    float veil = smoothstep(.94, 1.03, k) * (1. - smoothstep(3.1, 4.6, k));
    c += mix(light, tint, smoothstep(1., 2.3, k)) * plume * veil * .62 * show.x;
  }
  if (wave.y > .002) {
    float w = (d - wave.x) / wave.z;
    c += mix(tint, light, .45) * quiet(p) * wave.y * (exp(-w * w * 90.) * .55 + .28 * exp(min(w, 0.) * 2.6) * (1. - smoothstep(0., .05, w)) * smoothstep(0., .7, d / wave.x));
  }
  world(c, a, p, true);
  c = 1. - exp(-c * 1.12);
  float speck = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
  c += (speck - .5) / 255. * step(.002, c.g);
  colour = vec4(max(c, 0.), clamp(a, 0., 1.));
}`;

const flight = `${common}
uniform vec3 travel;
uniform float dust;
out vec3 spot;
out vec4 shade;
float chance(inout uint seed) {
  seed = seed * 747796405u + 2891336453u;
  uint word = ((seed >> ((seed >> 28u) + 4u)) ^ seed) * 277803737u;
  return float((word >> 22u) ^ word) / 4294967296.;
}
void main() {
  int id = gl_VertexID / 6, corner = gl_VertexID % 6;
  uint seed = uint(id) * 7u + 11u;
  float a = chance(seed), b = chance(seed), c = chance(seed), m = chance(seed), t = chance(seed);
  vec2 head, tail;
  float width, power;
  if (id < STARS) {
    float plane = id % 3 == 0 ? 1. : .55;
    float z = fract(b - travel.x * plane) * 1.5 + .035;
    vec2 ray = vec2(cos(a * 6.2831853), sin(a * 6.2831853)) * (.035 + .62 * pow(c, .7));
    float span = length(size) * .5;
    head = focus + ray * span / z;
    tail = focus + ray * span / (z + travel.y * plane * (.35 + .65 * z));
    width = clamp((.52 + 1.1 * pow(m, 9.)) / (z + .25), .55, 2.3);
    power = (.2 + .8 * pow(m, 2.5)) * smoothstep(1.5, .95, z) * smoothstep(.03, .16, z) * travel.z;
    power *= mix(1., .55, smoothstep(0., .1, travel.y));
  } else {
    float r = .17 + .95 * pow(b, .8);
    float turn = a * 6.2831853 + time * .125 * pow(r, -1.5);
    float back = turn - .007 / r;
    float sink = eye.x, rise = sqrt(1. - sink * sink), lift = (c - .5) * .022 * r;
    vec4 at = vec4(cos(turn), sin(turn), cos(back), sin(back)) * r;
    vec2 k = 3.6 / (3.6 - at.yw * rise);
    vec4 flat_ = vec4(at.x * k.x, (at.y * sink + lift) * k.x, at.z * k.y, (at.w * sink + lift) * k.y) * unit;
    mat2 roll = mat2(cos(eye.y), sin(eye.y), -sin(eye.y), cos(eye.y));
    head = focus + roll * flat_.xy;
    tail = focus + roll * flat_.zw;
    width = .42 + .4 * pow(m, 10.);
    power = dust * (.12 + .6 * pow(m, 4.)) * pow(.34 / r, .9) * (1. - smoothstep(.75, 1.12, r)) * (1. + .4 * cos(turn)) * .8;
  }
  vec2 line = head - tail;
  float far = length(line);
  line = far > .01 ? line / far : vec2(1., 0.);
  float half_ = max(width, .5 / ratio) + 1. / ratio;
  float end = corner == 1 || corner == 2 || corner == 4 ? 1. : -1.;
  float edge = corner == 2 || corner == 4 || corner == 5 ? 1. : -1.;
  vec2 at = (end > 0. ? head : tail) + line * end * half_ + vec2(-line.y, line.x) * edge * half_;
  spot = vec3(edge, end > 0. ? far / half_ + 1. : -1., far / half_);
  shade = vec4(mix(mix(tint, light, .4), vec3(1.), t * t), power * quiet(head));
  vec2 out_ = max(-max(head, tail), min(head, tail) - size);
  if (power < .004 || max(out_.x, out_.y) > 8.) at = vec2(-9.);
  gl_Position = vec4(at / size * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
}`;

const speck = `#version 300 es
precision mediump float;
in vec3 spot;
in vec4 shade;
out vec4 colour;
void main() {
  float past = clamp(spot.y, 0., spot.z);
  float r = length(vec2(spot.x, spot.y - past));
  float fade = spot.z < .5 ? 1. : .08 + .92 * pow(past / spot.z, 1.6);
  colour = vec4(shade.rgb * shade.a * exp(-r * r * 3.4) * fade, 0.);
}`;

const stars = 900;
const motes = 3600;

/** Clouds that repeat at their edges, in four grains. */
function clouds() {
  const side = 256;
  const pixels = new Uint8Array(side * side * 4);
  let seed = 41;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  [4, 6, 5, 16].forEach((first, channel) => {
    const sum = new Float32Array(side * side);
    for (let octave = 0, cells = first, weight = 0.5; octave < 4; octave++, cells *= 2, weight *= 0.55) {
      const values = Float32Array.from({ length: cells * cells }, random);
      const at = (x: number, y: number) => values[(y % cells) * cells + (x % cells)] as number;
      const ease = (t: number) => t * t * (3 - 2 * t);
      for (let y = 0; y < side; y++) {
        const fy = (y / side) * cells;
        const ty = ease(fy % 1);
        for (let x = 0; x < side; x++) {
          const fx = (x / side) * cells;
          const tx = ease(fx % 1);
          const [ix, iy] = [Math.floor(fx), Math.floor(fy)];
          const top = at(ix, iy) * (1 - tx) + at(ix + 1, iy) * tx;
          const low = at(ix, iy + 1) * (1 - tx) + at(ix + 1, iy + 1) * tx;
          sum[y * side + x] = (sum[y * side + x] as number) + (top * (1 - ty) + low * ty) * weight;
        }
      }
    }
    const { least, most } = sum.reduce((range, value) => ({ least: Math.min(range.least, value), most: Math.max(range.most, value) }), {
      least: 9,
      most: 0,
    });
    sum.forEach((value, index) => {
      pixels[index * 4 + channel] = ((value - least) / (most - least)) * 255;
    });
  });
  return { side, pixels };
}

function build(gl: WebGL2RenderingContext, vertex: string, fragment: string): Program {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error('No shader');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'No program');
  const places = new Map<string, WebGLUniformLocation | null>();
  const place = (name: string) => {
    if (!places.has(name)) places.set(name, gl.getUniformLocation(program, name));
    return places.get(name) ?? null;
  };
  const send = { 1: 'uniform1f', 2: 'uniform2f', 3: 'uniform3f', 4: 'uniform4f' } as const;
  return {
    use: () => gl.useProgram(program),
    set: (name, ...value) =>
      (gl[send[value.length as 1]] as (at: WebGLUniformLocation | null, ...value: number[]) => void).call(gl, place(name), ...value),
    list: (name, value) =>
      value.length === 6
        ? gl.uniform2fv(place(name), value)
        : value.length === 9
          ? gl.uniform3fv(place(name), value)
          : gl.uniform4fv(place(name), value),
    drop: () => gl.deleteProgram(program),
  };
}

const smooth = (from: number, to: number, value: number) => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};
const orbit = [
  { at: 0.37, size: 0.0095, start: 0.12 },
  { at: 0.58, size: 0.0175, start: 0.56 },
  { at: 0.84, size: 0.0125, start: 0.93 },
];

export type Stage = {
  width: number;
  height: number;
  ratio: number;
  focus: { x: number; y: number };
  /** Centre and half size of the words. The scene stays dark behind them. */
  words: { x: number; y: number; width: number; height: number };
  /** Radius of the dark disc of the sleeping star. */
  moon: number;
};

/** The sleeping star, and the way to it once it wakes. One canvas, moved on by the page a frame at a time. */
export class WakeSpace {
  private readonly gl: WebGL2RenderingContext;
  private readonly scene: Program;
  private readonly flight: Program;
  private stage: Stage | null = null;
  private clock = 40;
  private age = -1;
  private back = 0;
  private accepted = 0;
  private lit = 0;
  private litFor = 0;
  private end = 0;
  private way = 0;
  private speed = 0;

  constructor(canvas: HTMLCanvasElement, light: Rgb, tint: Rgb) {
    const gl = canvas.getContext('webgl2', { antialias: false, depth: false, powerPreference: 'low-power', failIfMajorPerformanceCaveat: true });
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    // Browsers draw on the processor without saying so, which takes it from everything else on the page.
    const drawn = info ? String(gl?.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
    if (!gl || /swiftshader|llvmpipe|softpipe|software|basic render/i.test(drawn)) throw new Error('No graphics chip');
    this.gl = gl;
    this.scene = build(gl, flat, scene);
    this.flight = build(gl, flight.replace('STARS', String(stars)), speck);
    const { side, pixels } = clouds();
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, side, side, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    for (const program of [this.scene, this.flight]) {
      program.use();
      program.set('light', ...light);
      program.set('tint', ...tint);
    }
  }

  place(stage: Stage) {
    this.stage = stage;
    const { gl } = this;
    const [width, height] = [Math.round(stage.width * stage.ratio), Math.round(stage.height * stage.ratio)];
    if (gl.canvas.width !== width || gl.canvas.height !== height) {
      gl.canvas.width = width;
      gl.canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
  }

  /** Moves everything on by this many seconds and tells whether something still moves. `step` is how far waking really is. */
  move(seconds: number, state: WakeState, step: number) {
    const near = (value: number, goal: number, time: number) => value + (goal - value) * (1 - Math.exp(-seconds / time));
    const awake = state !== 'asleep';
    if (!awake && this.age < 0) return false;
    if (this.age < 0) Object.assign(this, { age: 0, back: 0, accepted: 0, lit: 0, litFor: 0, end: 0 });
    this.age += seconds;
    this.clock += seconds;
    this.back = Math.min(1, Math.max(0, this.back + (awake ? -seconds / 0.4 : seconds / 0.9)));
    if (!awake && this.back === 1) this.age = -1;
    this.accepted = near(this.accepted, step > 0 ? 1 : 0, 0.7);
    this.lit = near(this.lit, step > 1 ? 1 : 0, 0.9);
    this.litFor = step > 1 ? this.litFor + seconds : 0;
    this.end = state === 'ending' ? Math.min(1, this.end + seconds / 0.55) : 0;
    const rush = smooth(0.22, 0.62, this.age) * Math.exp(-Math.max(0, this.age - 0.62) * 1.55);
    this.speed = 0.012 * smooth(0.2, 1, this.age) + 0.62 * rush + 0.35 * smooth(0, 0.5, this.end) * (1 - smooth(0.5, 1, this.end));
    this.way += this.speed * seconds;
    return true;
  }

  draw() {
    const { gl, age } = this;
    const stage = this.stage;
    const clock = this.clock;
    if (!stage || gl.isContextLost()) return;
    const { width, height, focus, words, ratio } = stage;
    const here = age < 0 ? 0 : 1 - smooth(0, 1, this.back);
    const end = smooth(0, 1, this.end);
    const born = Math.max(0, age - 0.25);
    const spread = Math.min(Math.max(width * 0.41, 300), height * 0.68, Math.max(200, (words.y - words.height - focus.y) * 3.6));
    const arrive = 1 - Math.exp(-Math.max(0, age - 0.45) / 1.15);
    const zoom = (0.03 + 0.85 * arrive + 0.22 * (1 - Math.exp(-age / 45))) * (1 - end * 0.97) * (0.35 + 0.65 * here);
    const unit = Math.max(1, spread * zoom);
    const sink = 0.185 + 0.035 * Math.sin(age * 0.105) + 0.1 * (1 - arrive);
    const roll = -0.24 + 0.07 * Math.sin(age * 0.083) - 0.5 * (1 - arrive) + end * 1.1;
    const flash = born > 0 ? 1.9 * Math.exp(-born * 6) : 0;
    const spring = born > 0 ? 1 - Math.exp(-born * 7) * Math.cos(born * 13) : 0;
    const star = Math.min(height, width * 1.4) * 0.0062 * (1 + 0.35 * arrive + 0.16 * this.lit) * (1 + flash * 0.55) * (1 + 0.25 * end);
    const wake = this.litFor > 0 && this.litFor < born ? this.litFor : born;
    const reach = Math.max(width, height) * (0.06 * wake + 0.62 * (1 - Math.exp(-wake * 1.35)));
    const planets = new Float32Array(12);
    const suns = new Float32Array(9);
    const orbits = new Float32Array(6);
    const rise = Math.sqrt(1 - sink * sink);
    orbit.forEach(({ at, size, start }, index) => {
      const turn = start * Math.PI * 2 + clock * 0.125 * at ** -1.5;
      const [x, z] = [Math.cos(turn) * at, Math.sin(turn) * at];
      const scale = 3.6 / (3.6 - z * rise);
      const [px, py] = [x * scale * unit, z * sink * scale * unit];
      const [c, s] = [Math.cos(roll), Math.sin(roll)];
      const grown = smooth(2 + index * 1.6, 7 + index * 2.4, age);
      planets.set(
        [focus.x + c * px - s * py, focus.y + s * px + c * py, size * (unit + 110) * scale * grown, (z > 0 ? 1 : -1) * here * (1 - end)],
        index * 4,
      );
      const [lx, ly, lz] = [-(c * x - s * z * sink), -(s * x + c * z * sink), -z * rise];
      suns.set([lx / at, ly / at, lz / at], index * 3);
      orbits.set([(((turn / (Math.PI * 2)) % 1) + 1) % 1, at], index * 2);
    });
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    for (const program of [this.scene, this.flight]) {
      program.use();
      program.set('size', width, height);
      program.set('focus', focus.x, focus.y);
      program.set('words', words.x, words.y, words.width, words.height);
      program.set('ratio', ratio);
      program.set('unit', unit);
      program.set('time', clock);
      program.set('eye', sink, roll, star, stage.moon * Math.max(0.02, age < 0 ? 1 : Math.max(1 - smooth(0, 0.24, age), 1 - here)));
    }
    this.scene.use();
    this.scene.list('planets[0]', planets);
    this.scene.list('suns[0]', suns);
    this.scene.list('orbits[0]', orbits);
    const formed = this.accepted * smooth(0.5, 2.6, age) * here * (1 - end * end);
    const rest = age < 0 ? 1 : Math.max(1 - smooth(0.05, 0.26, age), 1 - here);
    this.scene.set('show', rest, spring * here * (1 + flash), formed * (0.8 + 0.35 * this.lit), 0.5 + 0.5 * this.lit);
    this.scene.set(
      'wave',
      reach,
      here * 0.5 * Math.exp(-wake * 1.9) * smooth(0, 0.08, wake),
      30 + reach * 0.16,
      0.13 * here * smooth(0.3, 3.5, age) * (1 - end),
    );
    this.scene.set('gaps', 1 - Math.exp(-Math.max(0, age - 1) / 9));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (age < 0) return;
    this.flight.use();
    this.flight.set('travel', this.way, this.speed * 0.42, here * smooth(0.18, 0.5, age));
    this.flight.set('dust', formed);
    gl.drawArrays(gl.TRIANGLES, 0, (stars + motes) * 6);
  }

  /** The scene as it stands after a while, or the sleeping star, without the way there. */
  rest(awake: boolean, step: number) {
    this.age = -1;
    if (awake) for (let frame = 0; frame < 700; frame++) this.move(1 / 60, 'waking', step);
  }

  stop(forGood: boolean) {
    this.scene.drop();
    this.flight.drop();
    if (forGood) this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
