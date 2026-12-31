export type StarBox = { x: number; y: number; width: number; height: number; radius: number };
type Point = { x: number; y: number };
export type StarSky = {
  readonly canvas: HTMLCanvasElement;
  /** Stands in this element from now on. The canvas goes along when another screen takes over. */
  place: (host: Element) => void;
  /** Every star starts at a spot of its own, given as x, y and size, and the view rises to the sky. */
  rise: (focus: Point, spots: (home: Float32Array) => Float32Array) => void;
  /** The stars go to the edges of these boxes, and what is behind the sky lights up. */
  land: (boxes: () => StarBox[]) => void;
  /** Runs once the landing is this many seconds old. */
  when: (seconds: number, then: () => void) => () => void;
  readonly landing: boolean;
  stop: () => void;
};
declare global {
  interface Window {
    orbisStarSky?: StarSky | null | undefined;
  }
}

const names = {
  arrival: 'orbis-star-arrival',
  most: 16,
  /** Seconds: the way of a star to its edge, the first card that lights up, and how long one takes for it. */
  flight: 0.62,
  light: 0.7,
  glow: 0.36,
  common: `#version 300 es
precision highp float;
precision highp int;
uniform vec2 size, turn;
uniform vec4 boxes[16];
uniform vec2 kinds[16];
uniform float ratio, pan, landed;
uniform int count;
float ease(float x) { x = clamp(x, 0., 1.); return x * x * x * (x * (x * 6. - 15.) + 10.); }
vec2 spin(vec2 p, vec2 a) { return vec2(a.x * p.x - a.y * p.y, a.y * p.x + a.x * p.y); }
float dawn(vec2 p) {
  float far = length(p - size * .5) / length(size * .5);
  return smoothstep(far - .34, far + .42, landed * 1.78 - .36);
}
float inside(vec2 p, int i) {
  vec2 b = boxes[i].zw, q = abs(p - boxes[i].xy) - b + kinds[i].x;
  return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - kinds[i].x;
}`,
  flat: `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.); }`,
  /** The Milky Way, drawn once. */
  dust: `#version 300 es
precision highp float;
precision highp int;
uniform vec2 size;
uniform float scale;
out vec4 colour;
float chance(vec2 p) {
  uvec2 u = uvec2(ivec2(p) + 32768) * 1664525u + 1013904223u;
  u.x += u.y * 1664525u; u.y += u.x * 1664525u; u ^= u >> 16u;
  u.x += u.y * 1664525u; u.x ^= u.x >> 16u;
  return float(u.x >> 8u) / 16777215.;
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6. - 15.) + 10.);
  return mix(mix(chance(i), chance(i + vec2(1., 0.)), f.x), mix(chance(i + vec2(0., 1.)), chance(i + 1.), f.x), f.y);
}
float cloud(vec2 p) {
  float a = .5, s = 0.;
  for (int i = 0; i < 5; i++) { s += a * noise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p + 3.1; a *= .5; }
  return s;
}
vec2 rot(vec2 p, float a) { return vec2(cos(a) * p.x - sin(a) * p.y, sin(a) * p.x + cos(a) * p.y); }
float sq(float x) { return x * x; }
void main() {
  vec2 q = (gl_FragCoord.xy / scale - size * .5) / min(size.x - 280., size.y - 280.) * .9;
  q = rot(q, -.52);
  vec2 k = vec2(cloud(rot(q, .7) * 2.3 + 5.), cloud(rot(q, 1.9) * 2.3 + 17.)) - .5;
  q += k * .16;
  float w = .125 + .04 * k.x;
  float n = cloud(rot(q, .5) * 4.6 + k * 1.5 + vec2(0., 2.)), m = cloud(rot(q * vec2(.55, 1.), .9) * 6. + k * 1.3 + 72.), g = cloud(rot(q, 1.3) * 17. + 3.);
  float lane = smoothstep(.40, .60, m + .25 * (g - .5)) * exp(-sq((q.y + .025 * sin(q.x * 5.)) / (w * .55)));
  float light = exp(-sq(q.y / w)) * (.10 + 1.75 * n * n * (.55 + .9 * g)) * (1. - .88 * lane) * (.72 + .65 * exp(-sq((q.x - .05) / .33)));
  // Stars too far away to be seen one by one.
  float grain = pow(chance(gl_FragCoord.xy), 26.) * 1.5 + pow(chance(gl_FragCoord.xy + 900.), 9.) * .35;
  light = light * (.82 + .45 * g) + grain * (light * 1.5 + .035);
  colour = vec4(vec3(sqrt(clamp(light / 2.4, 0., 1.))), 1.);
}`,
  night: `
uniform sampler2D dust;
uniform float show, hidden, flight;
out vec4 colour;
void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y * ratio - gl_FragCoord.y) / ratio;
  vec2 pole = vec2(size.x * .5, size.y * 1.6);
  vec2 at = spin(p - vec2(0., pan) - pole, vec2(turn.x, -turn.y)) + pole;
  float band = texture(dust, (at + 140.) / (size + 280.)).r;
  float cover = 1. - dawn(p);
  if (hidden > 0.) cover = 1. - smoothstep(-.4, 0., p.y / size.y - 1.4 * (1. - hidden));
  float dim = 1. - .7 * smoothstep(0., .55, landed);
  float line = 0.;
  for (int i = 0; i < count; i++) {
    float s = inside(p, i);
    float in_ = smoothstep(.6, -.6, s);
    cover = mix(cover, 1. - kinds[i].y, in_);
    dim = mix(dim, 1., in_ * step(.001, landed));
    line = line * (1. - in_) + exp(-abs(s) * .95) * (1. - kinds[i].y);
  }
  vec3 c = vec3(.88, .94, 1.) * band * band * 2.4 * .21 * show * dim * cover + vec3(.82, .91, 1.) * line * .34 * smoothstep(.40, .70, flight);
  float speck = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
  colour = vec4(max(c + (speck - .5) / 255. * smoothstep(0., .004, c.g), 0.), cover);
}`,
  stars: `
in vec2 home;
in vec4 self;
in vec3 from;
in vec2 to;
uniform float show, clock, entered, way, flight;
uniform vec2 focus;
out vec3 light;
out float wide, span;
vec2 edge(vec4 b, float q, float u) {
  vec2 lo = b.xy - b.zw, hi = b.xy + b.zw, s = b.zw * 2., p;
  float d = u * 2. * (s.x + s.y);
  if (d < s.x) p = lo + vec2(d, 0.);
  else if ((d -= s.x) < s.y) p = vec2(hi.x, lo.y + d);
  else if ((d -= s.y) < s.x) p = vec2(hi.x - d, hi.y);
  else p = vec2(lo.x, hi.y - d + s.x);
  vec2 c = clamp(p, lo + q, hi - q), e = p - c;
  if (abs(e.x) > .01 && abs(e.y) > .01) p = c + normalize(e) * q;
  return p;
}
void main() {
  vec2 pole = vec2(size.x * .5, size.y * 1.6);
  vec2 sky = spin(home - pole, turn) + pole + vec2(0., pan);
  float m = self.x, bright = m * m * m;
  float wide_ = .5 + .85 * bright;
  float power = (.16 + .84 * bright) * (.84 + .16 * sin(clock * (.5 + self.y) + self.z * 40.));
  vec2 p = sky;
  if (way > .5) {
    vec2 d = from.xy - focus;
    float go = way < 1.5 ? ease((entered - .12 - .16 * self.y) / 1.05) : 1. - pow(1. - clamp(entered / 1.05, 0., 1.), 4.);
    float a = way < 1.5 ? 1.5 * go : 0.;
    p = mix(focus + spin(d, vec2(cos(a), sin(a))) * (1. + 1.6 * go), sky, go * go * (3. - 2. * go));
    float whole = way < 1.5 ? 1. - smoothstep(0., .5, go) : 0.;
    wide_ = mix(from.z, wide_, smoothstep(0., .5, go));
    power = mix(power, .3 * from.z, whole);
  }
  if (landed > 0.) {
    float far = length(sky - size * .5) / length(size * .5);
    if (to.x >= 0.) {
      int i = int(to.x);
      vec2 goal = edge(boxes[i], kinds[i].x, to.y), d = goal - p;
      float k = ease((flight - .04 * self.y - .10 * far) / .5);
      p = p + d * k + vec2(-d.y, d.x) * sin(3.14159 * k) * (self.z - .5) * .16;
      float covered = 0.;
      for (int j = i + 1; j < count; j++) if (inside(goal, j) < 0.) covered = 1.;
      power = mix(power, (.22 + .78 * m * m) * (1. - covered), k) * (1. - smoothstep(.25, 1., kinds[i].y));
      wide_ = mix(wide_, .6 + .5 * m * m, k);
    } else {
      float stays = 1. - dawn(p);
      for (int i = 0; i < count; i++) if (inside(p, i) < 0.) stays = 1. - kinds[i].y;
      power *= stays * (1. - .45 * smoothstep(0., .5, landed));
    }
  }
  power *= show;
  wide = max(wide_, .55) * ratio;
  float halo = 1. + 2.2 * bright * step(.72, m);
  span = gl_PointSize = ceil(wide * 4.8 * halo) + 1.;
  gl_Position = vec4(p / size * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  light = mix(vec3(.80, .90, 1.), vec3(1.), self.w) * power * min(1., wide_ / .55);
  if (power < .004) gl_Position = vec4(9.);
}`,
  star: `#version 300 es
precision highp float;
in vec3 light;
in float wide, span;
out vec4 colour;
void main() {
  float e = length(gl_PointCoord - .5) * span / wide;
  colour = vec4(light * (exp(-e * e * .9) + .05 * exp(-e * .75) * smoothstep(5., 2., e)), 0.);
}`,
};

/** Draws the sky of the loading screen. Also runs as text in the page, before anything else was loaded, so it can only use what it is given. */
function drawStarSky(given: typeof names): StarSky | null {
  const root = document.documentElement;
  const canvas = document.createElement('canvas');
  Object.assign(canvas.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none' });
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, powerPreference: 'low-power', failIfMajorPerformanceCaveat: true });
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  // Browsers draw on the processor without saying so, which takes it from the page that is loading.
  if (!gl || /swiftshader|llvmpipe|softpipe|software|basic render/i.test(info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : ''))
    return null;
  const still =
    root.dataset.orbisMotion === 'reduced' || root.dataset.orbisEffects === 'low' || matchMedia('(prefers-reduced-motion: reduce)').matches;

  const parallel = gl.getExtension('KHR_parallel_shader_compile');
  const build = (vertex: string, fragment: string) => {
    const program = gl.createProgram() as WebGLProgram;
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type) as WebGLShader;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    for (const [at, name] of ['home', 'self', 'from', 'to'].entries()) gl.bindAttribLocation(program, at, name);
    gl.linkProgram(program);
    return program;
  };
  const dust = build(given.flat, given.dust);
  const night = build(given.flat, given.common + given.night);
  const stars = build(given.common + given.stars, given.star);
  const programs = [dust, night, stars];

  let saved: [number, number, number, number] | undefined;
  try {
    const value = JSON.parse(sessionStorage.getItem(given.arrival) ?? 'null');
    sessionStorage.removeItem(given.arrival);
    if (Array.isArray(value) && value.length === 4 && value.every(Number.isFinite) && Math.abs(Date.now() - value[0]) < 20_000)
      saved = value as typeof saved;
  } catch {
    // The sky starts anew then.
  }
  const continues = saved?.[2] === innerWidth && saved[3] === innerHeight;
  const wake = root.hasAttribute('data-orbis-wake-arrival') ? Number.parseFloat(root.style.getPropertyValue('--wake-star')) : Number.NaN;
  const updated = root.hasAttribute('data-orbis-operation-boot') || root.hasAttribute('data-orbis-update-arrival');

  let clock = continues && saved ? saved[1] : 0;
  let entered = continues ? 9 : 0;
  /** 0 fades in, 1 opens out of the given spots, 2 opens out of one point, 3 only rises. */
  let way = continues || still ? 0 : wake > 0 ? 2 : updated ? 3 : 0;
  let focus = { x: innerWidth / 2, y: wake > 0 ? wake : innerHeight / 2 };
  let landed = -1;
  let boxes: (() => StarBox[]) | undefined;
  let waits: Array<{ at: number; then: () => void }> = [];
  let [width, height, ratio, amount, frame, last, alone] = [0, 0, 1, 0, 0, 0, 0];
  let home = new Float32Array(0);
  let ready = false;
  let stopped = false;
  const buffers = [2, 4, 3, 2].map((parts, at) => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, parts, gl.FLOAT, false, 0, 0);
    return buffer;
  });
  const fill = (at: number, data: Float32Array) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers[at] as WebGLBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  };
  const pen = { take: (program: WebGLProgram) => gl.useProgram(program) };
  const known = new Map<string, WebGLUniformLocation | null>();
  const send = (program: WebGLProgram, name: string, ...value: number[]) => {
    const key = programs.indexOf(program) + name;
    if (!known.has(key)) known.set(key, gl.getUniformLocation(program, name));
    const at = known.get(key) ?? null;
    if (value.length === 1) gl.uniform1f(at, value[0] as number);
    else gl.uniform2f(at, value[0] as number, value[1] as number);
  };
  const random = (seed: number) => {
    let at = seed;
    return () => {
      at = (at * 16807) % 2147483647;
      return at / 2147483647;
    };
  };
  const smooth = (x: number) => {
    const t = Math.max(0, Math.min(1, x));
    return t * t * (3 - 2 * t);
  };

  /** The same stars for the same size of the window, on every page. */
  const scatter = () => {
    const chance = random(23);
    const normal = () => Math.sqrt(-2 * Math.log(chance() + 1e-9)) * Math.cos(6.2831853 * chance());
    amount = Math.round(Math.min(3600, Math.max(900, (width * height) / 640)));
    home = new Float32Array(amount * 2);
    const self = new Float32Array(amount * 4);
    const near = Math.min(width, height) / 0.9;
    for (let index = 0; index < amount; index++) {
      let x = (chance() * 1.16 - 0.08) * width;
      let y = (chance() * 1.16 - 0.08) * height;
      if (index % 5 < 2) {
        const along = (chance() - 0.5) * 1.3 * Math.hypot(width, height);
        const across = normal() * 0.11 * near;
        x = width / 2 + along * Math.cos(0.52) - across * Math.sin(0.52);
        y = height / 2 + along * Math.sin(0.52) + across * Math.cos(0.52);
      }
      home.set([x, y], index * 2);
      self.set([chance() ** 1.1, chance(), chance(), chance()], index * 4);
    }
    fill(0, home);
    fill(1, self);
    const out = new Float32Array(amount * 3);
    for (let index = 0; index < amount; index++) {
      const [x, y] = [(home[index * 2] ?? 0) - focus.x, (home[index * 2 + 1] ?? 0) - focus.y];
      out.set([focus.x + (x * 0.5 - y * 0.32) * 0.3, focus.y + (y * 0.5 + x * 0.32) * 0.3, 0.6], index * 3);
    }
    fill(2, out);
    fill(3, new Float32Array(amount * 2).fill(-1));
  };
  /** Each spot on an edge takes one of the stars that are close to it. */
  const assign = () => {
    const chance = random(71);
    const free = Array.from({ length: amount }, (_, index) => index);
    const spots: Array<[number, number, number, number]> = [];
    const list = seen();
    const all = list.reduce((sum, box) => sum + 2 * (box.width + box.height), 0);
    const step = Math.max(width < 700 ? 9 : 10, all / Math.max(1, amount * 0.86));
    for (const [index, box] of list.entries()) {
      const { width: w, height: h } = box;
      const around = 2 * (w + h);
      const steps = Math.round(around / step);
      for (let at = 0; at < steps; at++) {
        const u = Math.min(0.9999, (at + chance() * 0.8) / steps);
        const d = u * around;
        const [x, y] =
          d < w
            ? [box.x + d, box.y]
            : d < w + h
              ? [box.x + w, box.y + d - w]
              : d < 2 * w + h
                ? [box.x + 2 * w + h - d, box.y + h]
                : [box.x, box.y + around - d];
        if (x > -20 && y > -20 && x < width + 20 && y < height + 20) spots.push([index, u, x, y]);
      }
    }
    for (let index = spots.length - 1; index > 0; index--) {
      const other = Math.floor(chance() * (index + 1));
      [spots[index], spots[other]] = [spots[other] as (typeof spots)[0], spots[index] as (typeof spots)[0]];
    }
    const to = new Float32Array(amount * 2).fill(-1);
    for (const [index, u, x, y] of spots) {
      let best = -1;
      let least = Number.POSITIVE_INFINITY;
      for (let tries = 0; tries < 14 && free.length; tries++) {
        const at = Math.floor(chance() * free.length);
        const star = free[at] as number;
        const far = Math.hypot((home[star * 2] ?? 0) - x, (home[star * 2 + 1] ?? 0) - y);
        if (far < least) [best, least] = [at, far];
      }
      if (best < 0) break;
      const star = free[best] as number;
      free[best] = free.at(-1) as number;
      free.pop();
      to.set([index, u], star * 2);
    }
    fill(3, to);
  };
  const seen = () =>
    (boxes?.() ?? [])
      .filter((box) => box.width > 8 && box.height > 8 && box.x < width && box.y < height && box.x + box.width > 0 && box.y + box.height > 0)
      .slice(-given.most);

  const fit = () => {
    const next = [canvas.clientWidth || innerWidth, canvas.clientHeight || innerHeight] as const;
    if (next[0] === width && next[1] === height) return;
    [width, height] = next;
    ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(9_000_000 / (width * height)));
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    scatter();
    if (landed >= 0) assign();
    const [wide, high] = [width + 280, height + 280];
    const scale = Math.min(0.75, Math.sqrt(1_600_000 / (wide * high)));
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, Math.ceil(wide * scale), Math.ceil(high * scale), 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    for (const [name, value] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ] as const)
      gl.texParameteri(gl.TEXTURE_2D, name, value);
    const target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.viewport(0, 0, Math.ceil(wide * scale), Math.ceil(high * scale));
    gl.disable(gl.BLEND);
    pen.take(dust);
    send(dust, 'size', wide, high);
    send(dust, 'scale', scale);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(target);
  };

  const draw = () => {
    fit();
    const angle = 0.07 * (1 - Math.exp(-clock / 32));
    const list = landed < 0 ? [] : seen();
    const each = Math.min(0.045, 0.26 / Math.max(1, list.length));
    const places = list.map((box) => box.y + box.x * 0.3);
    const lit = places.map((place) => smooth((landed - given.light - places.filter((other) => other < place).length * each) / given.glow));
    const rises = way === 1 || way === 3;
    const rest = way === 1 ? 1 - smooth(entered / 1.25) : (1 - Math.min(1, entered / 1.1)) ** 4;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    for (const program of [night, stars]) {
      pen.take(program);
      send(program, 'size', width, height);
      send(program, 'turn', Math.cos(angle), Math.sin(angle));
      send(program, 'ratio', ratio);
      send(program, 'pan', rises ? -rest * height * (way === 1 ? 1 : 0.6) : 0);
      send(program, 'hidden', way === 1 ? rest : 0);
      send(program, 'landed', landed < 0 ? 0 : Math.max(0.0001, Math.min(1, (landed - 0.16) / 0.86)));
      send(program, 'flight', Math.max(0, landed));
      send(program, 'show', still || continues || way === 1 ? 1 : smooth(entered / 0.45));
      send(program, 'clock', clock);
      send(program, 'entered', entered);
      send(program, 'way', way === 1 || way === 2 ? way : 0);
      send(program, 'focus', focus.x, focus.y);
      gl.uniform1i(gl.getUniformLocation(program, 'count'), list.length);
      if (list.length) {
        gl.uniform4fv(
          gl.getUniformLocation(program, 'boxes'),
          list.flatMap((box) => [box.x + box.width / 2, box.y + box.height / 2, box.width / 2, box.height / 2]),
        );
        gl.uniform2fv(
          gl.getUniformLocation(program, 'kinds'),
          list.flatMap((box, index) => [Math.min(box.radius, box.width / 2, box.height / 2), lit[index] ?? 0]),
        );
      }
      if (program === night) gl.drawArrays(gl.TRIANGLES, 0, 3);
      else gl.drawArrays(gl.POINTS, 0, amount);
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    removeEventListener('resize', again);
    removeEventListener('pagehide', keep);
    canvas.removeEventListener('webglcontextlost', stop);
    if (canvas.parentElement && landed < 0) canvas.parentElement.dataset.starSky = 'plain';
    canvas.remove();
    for (const wait of waits.splice(0)) wait.then();
    if (window.orbisStarSky === sky) window.orbisStarSky = undefined;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  };
  const keep = () => {
    if (landed >= 0 || !canvas.isConnected) return;
    try {
      sessionStorage.setItem(given.arrival, JSON.stringify([Date.now(), clock, innerWidth, innerHeight]));
    } catch {
      // The next page starts with a sky of its own then.
    }
  };
  const compiled = () => programs.every((program) => !parallel || gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR));
  const paint = (time: number) => {
    frame = 0;
    if (stopped) return;
    // Another screen may take the canvas over within the same moment.
    if (!canvas.isConnected) {
      if (++alone > 3) return stop();
      frame = requestAnimationFrame(paint);
      return;
    }
    alone = 0;
    if (!ready) {
      if (!compiled()) {
        frame = requestAnimationFrame(paint);
        return;
      }
      if (programs.some((program) => !gl.getProgramParameter(program, gl.LINK_STATUS))) return stop();
      ready = true;
    }
    const passed = last ? Math.min(0.05, (time - last) / 1000) : 0;
    last = time;
    clock += passed;
    entered += passed;
    if (landed >= 0) landed += passed;
    try {
      draw();
    } catch {
      return stop();
    }
    const due = waits.filter((wait) => landed >= wait.at);
    waits = waits.filter((wait) => !due.includes(wait));
    for (const wait of due) wait.then();
    if (!still && !stopped) frame = requestAnimationFrame(paint);
  };
  const again = () => {
    if (!frame && !stopped) frame = requestAnimationFrame(paint);
  };

  const sky: StarSky = {
    canvas,
    place(host) {
      host.append(canvas);
      (host as HTMLElement).dataset.starSky = 'live';
      if (!continues || ready) return again();
      // The page before showed this very picture, so the first one of this page is already it.
      cancelAnimationFrame(frame);
      paint(performance.now());
    },
    rise(from, spots) {
      fit();
      fill(2, spots(home));
      [way, entered, last, focus] = [1, 0, 0, from];
      again();
    },
    land(read) {
      boxes = read;
      fit();
      assign();
      landed = 0;
      again();
    },
    when(at, then) {
      const wait = { at, then };
      waits.push(wait);
      return () => {
        waits = waits.filter((other) => other !== wait);
      };
    },
    get landing() {
      return landed >= 0;
    },
    stop,
  };
  addEventListener('resize', again);
  addEventListener('pagehide', keep);
  canvas.addEventListener('webglcontextlost', stop);
  return sky;
}

const wanted = '[data-star-sky]';
/** A theme brings its own screen, and so does a restore that shows the Home of the page before. */
const others = ['data-orbis-theme', 'data-orbis-carried-home', 'data-orbis-reset-startup'];
function startStarSky(given: typeof names, draw: typeof drawStarSky, host: string, others: string[]) {
  try {
    const root = document.documentElement;
    const element = document.querySelector<HTMLElement>(host);
    if (!element || others.some((name) => root.hasAttribute(name)) || root.querySelector('[data-orbis-first-screen]')) return;
    element.dataset.starSky = 'plain';
    window.orbisStarSky = matchMedia('(forced-colors: active)').matches ? null : draw(given);
    window.orbisStarSky?.place(element);
  } catch {
    window.orbisStarSky = null;
  }
}
export const starSkyBootstrap = `(${startStarSky.toString()})(${JSON.stringify(names)}, ${drawStarSky.toString()}, ${JSON.stringify(wanted)}, ${JSON.stringify(others)})`;

/** The one sky of this page. Null where there is no graphics chip for it. */
export function starSky() {
  if (typeof window === 'undefined' || typeof matchMedia !== 'function') return null;
  if (window.orbisStarSky === undefined) {
    try {
      window.orbisStarSky = matchMedia('(forced-colors: active)').matches ? null : drawStarSky(names);
    } catch {
      window.orbisStarSky = null;
    }
  }
  return window.orbisStarSky ?? null;
}
/** The sky, if it is what this surface shows right now. */
export const starSkyOf = (surface: Element | null) => {
  const sky = typeof window === 'undefined' ? null : window.orbisStarSky;
  return sky && surface?.contains(sky.canvas) ? sky : null;
};
