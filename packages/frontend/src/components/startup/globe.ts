import { spiralArm } from '@/components/orbis-logo/orbis-logo';

/** A round spot on the screen: its middle and its radius. */
export type Spot = { x: number; y: number; r: number };
export type Globe = {
  readonly canvas: HTMLCanvasElement;
  /** Stands in this element from now on. The canvas goes along when another screen takes over. */
  place: (host: Element) => void;
  /** The Orbis mark, whose arms reach this far, becomes the galaxy in the ball. */
  grow: (mark: Spot) => void;
  /** The ball floats to this spot, or back to the middle. */
  float: (to: Spot | null) => void;
  /** The ball comes closer until it is around everything. The picture is what is seen in it. */
  open: (picture: Promise<TexImageSource | null>, each: (seconds: number) => void) => void;
  /** Runs once the ball has been opening for this many seconds. */
  when: (seconds: number, then: () => void) => () => void;
  readonly opening: boolean;
  stop: () => void;
};
declare global {
  interface Window {
    orbisGlobe?: Globe | null | undefined;
  }
}

/** The middle line of one arm of the mark, around its centre. */
function armLine() {
  const at = (spiralArm.match(/-?\d+(?:\.\d+)?/g) ?? []).map((value) => Number(value) - 32);
  const line: number[] = [];
  const pieces = (at.length - 2) / 6;
  for (let step = 0; step <= 32; step++) {
    const along = (step / 32) * pieces;
    const piece = Math.min(pieces - 1, Math.floor(along));
    const [t, u] = [along - piece, 1 - along + piece];
    for (const axis of [0, 1]) {
      const [a = 0, b = 0, c = 0, d = 0] = [0, 2, 4, 6].map((step) => at[piece * 6 + step + axis]);
      line.push(Number((u ** 3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t ** 3 * d).toFixed(2)));
    }
  }
  return line;
}

const names = {
  kept: 'orbis-globe-arrival',
  line: armLine(),
  /** Seconds: until the mark or the wake galaxy is the ball, and until the ball has opened. */
  growing: 1.25,
  opening: 1.2,
  flat: `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.); }`,
  common: `#version 300 es
precision highp float;
precision highp int;
out vec4 colour;
float sq(float x) { return x * x; }
vec2 rot(vec2 p, float a) { float c = cos(a), s = sin(a); return vec2(c * p.x - s * p.y, s * p.x + c * p.y); }
float chance(vec2 p) {
  uvec2 u = uvec2(ivec2(p) + 32768) * 1664525u + 1013904223u;
  u.x += u.y * 1664525u; u.y += u.x * 1664525u; u ^= u >> 16u;
  u.x += u.y * 1664525u; u.x ^= u.x >> 16u;
  return float(u.x >> 8u) / 16777215.;
}`,
  /** How far every point is from the arms of the mark, drawn once. */
  arms: `
uniform vec2 line[33];
void main() {
  vec2 p = gl_FragCoord.xy / 256. * 80. - 40.;
  float best = 1e9;
  for (int arm = 0; arm < 3; arm++) {
    vec2 q = rot(p, -2.0943951 * float(arm));
    for (int i = 0; i < 32; i++) {
      vec2 a = q - line[i], b = line[i + 1] - line[i], d = a - b * clamp(dot(a, b) / dot(b, b), 0., 1.);
      best = min(best, dot(d, d));
    }
  }
  colour = vec4(vec3(sqrt(min(1., sqrt(best) / 20.))), 1.);
}`,
  /** The galaxy seen from above, drawn once. It has the arms of the mark. */
  galaxy: `
uniform sampler2D arms;
uniform float side;
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6. - 15.) + 10.);
  return mix(mix(chance(i), chance(i + vec2(1., 0.)), f.x), mix(chance(i + vec2(0., 1.)), chance(i + 1.), f.x), f.y);
}
float cloud(vec2 p) {
  float a = .5, s = 0.;
  for (int i = 0; i < 6; i++) { s += a * noise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p + 3.1; a *= .5; }
  return s;
}
void main() {
  vec2 s = (gl_FragCoord.xy / side - .5) * 3.5;
  float e = length(s);
  vec2 at = clamp(s * 28., -39.8, 39.8);
  float far = texture(arms, at / 80. + .5).r;
  float D = far * far * 20. - 1.8 + length(s * 28. - at);
  float w = 2. + 5.5 * e;
  vec2 stream = rot(s, log(e + .12) * 2.4);
  float dust = cloud(stream * 5. + 7.);
  float arm = exp(-sq(max(D + 1., 0.) / w));
  float light = arm * (.12 + 1.25 * dust * dust) * exp(-e * 1.15) * 1.7 + exp(-e * 3.6) * .32 + exp(-e * e * 190.) * 1.1;
  float vein = abs(cloud(stream * 3.1 + 31.) - .5);
  light *= 1. - .5 * exp(-sq(vein / .035)) * smoothstep(.12, .4, e);
  vec2 cell = floor(s * 90.), spot = fract(s * 90.) - .5 - (vec2(chance(cell + 9.), chance(cell + 23.)) - .5) * .5;
  light += exp(-dot(spot, spot) * 38.) * step(.86, chance(cell + 3.)) * sq(chance(cell + 71.)) * (.12 + arm) * exp(-e * .9) * .9;
  light *= smoothstep(1.6, .9, e);
  colour = vec4(vec3(sqrt(clamp(light / 2.4, 0., 1.)) + (chance(gl_FragCoord.xy) - .5) / 255.), 1.);
}`,
  /** One frame. */
  scene: `
uniform sampler2D arms, galaxy, picture;
uniform vec2 size, middle, stretch;
uniform float ratio, ball, clock, show, near, nearer, cover, glass, core, mark, plain, sink, roll, turn, seen, opening;
const vec3 ice = vec3(.88, .94, 1.);
float layer(vec2 p, float g, float many, float w) {
  vec2 c = floor(p / g);
  if (chance(c + 3.) < 1. - many) return 0.;
  vec2 at = (c + .5 + (vec2(chance(c + 9.), chance(c + 23.)) - .5) * .6) * g;
  float s = chance(c + 71.), e = length(p - at) / w;
  return (exp(-e * e) + .05 * s * exp(-e * .55)) * (.18 + .82 * s * s * s) * (.85 + .15 * sin(clock * (.5 + s) + chance(c + 5.) * 40.));
}
vec3 sky(vec2 p) { return ice * (layer(p, 8., .07, .55) * .55 + layer(p + 40., 27., .16, .8) * .9 + layer(p + 90., 110., .30, 1.25) * 1.2); }
float lamp(vec2 q, vec2 c, vec2 h, float s) { vec2 e = abs(q - c) - h; return smoothstep(s, -s, e.x) * smoothstep(s, -s, e.y); }
vec3 room(vec3 n) {
  vec2 q = n.xy / (1.08 + n.z);
  float a = sin(clock * .35) * .12;
  return vec3(.92, .96, 1.) * lamp(q, vec2(-.12 + a, -.52), vec2(.42, .13), .13) * 1.9 + vec3(.80, .88, 1.) * lamp(q, vec2(.74, .02 - a), vec2(.04, .42), .09) * 1.1
    + vec3(1., .97, .93) * lamp(q, vec2(-.2, .86), vec2(.6, .1), .3) * .34 + vec3(.05, .056, .062) * (1. - q.y * .7);
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y * ratio - gl_FragCoord.y) / ratio;
  vec2 x = (p - middle) / ball / stretch;
  float e = length(x), small = min(size.x, size.y), out_ = 1. - near, edge = 1. - smoothstep(.5, .95, near);
  vec3 c = vec3(0.);
  float solid = cover;
  float whole = smoothstep(1. + .8 / ball, 1. - .8 / ball, e);

  if (glass < 1. || e > 1. - 2. / ball) {
    c = sky(p) * .40 * out_ + ice * .030 * exp(-dot(p - middle, p - middle) / sq(small) * 2.6) * out_;
    c *= cover;
  }

  float inner = mix(1., whole, glass);
  if (inner > 0. && e < 3.) {
    float bend = mix(plain, 1.16 * (.56 + .62 * pow(min(e, 1.), 5.)), glass);
    vec2 q = rot(x * bend + vec2(0., .02 * glass), -roll);
    q.y /= sink;
    float g = length(q);
    vec3 light = vec3(0.);
    if (core > 0. && g < 1.7) {
      vec2 s = rot(q, -turn);
      float v = texture(galaxy, s / 3.5 + .5).r;
      light = ice * v * v * 2.4 * .95;
      if (mark > 0.) {
        float far = texture(arms, clamp(s * 28., -39.8, 39.8) / 80. + .5).r, unit = ball / plain / 28.;
        float D = min(far * far * 20. - 1.6, g * 28. - 3.2) * unit;
        float line = smoothstep(.6 / ratio, -.6 / ratio, D) * mix(1., .2, clamp((g - .65) / .35, 0., 1.));
        light = mix(light, vec3(.955, .975, .97) * line, mark);
      }
    }
    vec3 deep = core > 0. ? sky(middle + x * bend / 1.16 * ball * 1.3) * .55 + vec3(.010, .012, .015) : vec3(.004, .005, .006);
    vec3 b = light + deep * glass;
    if (glass > 0. && e < 1.02) {
      float z = sqrt(max(0., 1. - e * e));
      vec3 N = vec3(x, z);
      if (seen > 0.) {
        vec2 at = (middle + (p - middle) * (1. + (.42 + .5 * e * e) * (1. - nearer))) / size;
        b = mix(b, texture(picture, at).rgb, seen);
      }
      float fresnel = .05 + .95 * pow(1. - z, 3.5);
      float below = max(0., dot(x / max(e, .01), vec2(.42, .91)));
      vec3 surface = (room(vec3(2. * z * N.xy, 2. * z * z - 1.)) * (fresnel * 1.15 + .055) * smoothstep(.997, .965, e)
        + ice * (.34 * pow(e, 14.) * below * below + .10 * pow(e, 7.) * below + .10 * pow(e, 22.))) * edge;
      b = mix(b, b * (1. - .55 * pow(e, 8.) * edge) + surface * mix(1.9, 1., max(core, seen)), glass);
    }
    c = mix(c + light * inner, b, whole * glass);
    solid = mix(solid, 1., whole * glass);
  }

  if (opening > 0.) {
    float far = length(p - size * .5) / length(size * .5);
    float clear = smoothstep(far - .32, far + .32, opening * 1.64 - .32) * whole;
    c *= 1. - clear;
    solid *= 1. - clear;
  }
  c *= show;
  float speck = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
  c += (speck - .5) / 255. * smoothstep(0., .004, c.g) * solid;
  colour = vec4(max(c, 0.), solid);
}`,
};

/** Draws the ball of the loading screen. Also runs as text in the page, before anything else was loaded, so it can only use what it is given. */
function drawGlobe(given: typeof names): Globe | null {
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
  const build = (source: string) => {
    const program = gl.createProgram() as WebGLProgram;
    for (const [type, text] of [
      [gl.VERTEX_SHADER, given.flat],
      [gl.FRAGMENT_SHADER, given.common + source],
    ] as const) {
      const shader = gl.createShader(type) as WebGLShader;
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    return program;
  };
  const programs = [given.arms, given.galaxy, given.scene].map(build) as [WebGLProgram, WebGLProgram, WebGLProgram];
  const pen = { take: (program: WebGLProgram) => gl.useProgram(program) };
  const known = new Map<string, WebGLUniformLocation | null>();
  const at = (name: string) => {
    if (!known.has(name)) known.set(name, gl.getUniformLocation(programs[2], name));
    return known.get(name) ?? null;
  };

  /** The galaxy of the wake screen as it was last seen. */
  type Wake = Spot & { sink: number; roll: number };
  type Kept = { at: number; clock: number; width: number; height: number; grown: number; from: Spot | null; wake: Wake | null };
  let kept: Kept | undefined;
  try {
    const value = JSON.parse(sessionStorage.getItem(given.kept) ?? 'null') as Kept | null;
    sessionStorage.removeItem(given.kept);
    if (value && Math.abs(Date.now() - value.at) < 20_000 && value.width === innerWidth && value.height === innerHeight) kept = value;
  } catch {
    // The ball starts anew then.
  }
  const awoken = (): Wake | null => {
    if (still || !root.hasAttribute('data-orbis-wake-arrival')) return null;
    const [y, r, sink, roll] = ['star', 'reach', 'sink', 'roll'].map((name) => Number.parseFloat(root.style.getPropertyValue(`--wake-${name}`)));
    return y && r && sink && roll ? { x: innerWidth / 2, y, r, sink, roll } : null;
  };

  let clock = kept?.clock ?? 0;
  let grown = kept?.grown ?? 0;
  /** What the ball comes from: the mark of the update, the galaxy of the wake screen, or nothing. */
  let wake = kept ? kept.wake : awoken();
  let from: Spot | null = kept?.from ?? null;
  let host: Spot | null = null;
  let stand: Spot | undefined;
  let opened = -1;
  let each: ((seconds: number) => void) | undefined;
  let source: TexImageSource | null | undefined;
  let seen = false;
  /** Seconds the ball still waits for the picture before it opens. */
  let patience = 0;
  let waits: Array<{ at: number; then: () => void }> = [];
  let [width, height, ratio, frame, last, alone] = [0, 0, 1, 0, 0, 0];
  let ready = false;
  let filled = false;
  let stopped = false;
  if (still) grown = 9;

  const clamp = (x: number) => Math.max(0, Math.min(1, x));
  const smooth = (x: number) => clamp(x) ** 2 * (3 - 2 * clamp(x));
  const ease = (x: number) => clamp(x) ** 3 * (clamp(x) * (clamp(x) * 6 - 15) + 10);
  /** Gives way and swings back, from this moment on. */
  const swing = (seconds: number) => (seconds > 0 && !still ? seconds * Math.exp(-4.2 * seconds) * Math.sin(10 * seconds) : 0);
  const rest = (): Spot => {
    const small = Math.min(width, height);
    return host ?? { x: width / 2, y: height / 2, r: Math.max(small * 0.235, Math.min(small * 0.3, 120)) };
  };

  const texture = (unit: number, mips: boolean, wrap: number) => {
    const made = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, made);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    return made;
  };
  /** Draws one of the pictures that stay the same. */
  const once = (unit: number, program: WebGLProgram, side: number, mips: boolean, prepare: () => void) => {
    const made = texture(unit, mips, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, side, side, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, made, 0);
    gl.viewport(0, 0, side, side);
    pen.take(program);
    prepare();
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(target);
    if (mips) gl.generateMipmap(gl.TEXTURE_2D);
  };
  const prepare = () => {
    texture(2, false, gl.MIRRORED_REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    pen.take(programs[2]);
    for (const name of ['arms', 'galaxy', 'picture']) gl.uniform1i(at(name), 2);
  };
  /** Only the end of an update and a wake bring a galaxy along. */
  const fill = () => {
    filled = true;
    const [arms, galaxy, scene] = programs;
    once(0, arms, 256, false, () => gl.uniform2fv(gl.getUniformLocation(arms, 'line'), given.line));
    const side = innerWidth < 700 ? 1024 : 1536;
    once(1, galaxy, side, true, () => {
      gl.uniform1i(gl.getUniformLocation(galaxy, 'arms'), 0);
      gl.uniform1f(gl.getUniformLocation(galaxy, 'side'), side);
    });
    pen.take(scene);
    for (const [unit, name] of ['arms', 'galaxy'].entries()) gl.uniform1i(at(name), unit);
  };

  const fit = () => {
    const next = [canvas.clientWidth || innerWidth, canvas.clientHeight || innerHeight] as const;
    if (next[0] === width && next[1] === height) return;
    [width, height] = next;
    stand = undefined;
    ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(6_000_000 / (width * height)));
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  };

  const draw = (passed: number) => {
    fit();
    const goal = rest();
    const pull = stand && !still ? 1 - Math.exp(-passed * 5) : 1;
    const held = stand ?? goal;
    stand = { x: held.x + (goal.x - held.x) * pull, y: held.y + (goal.y - held.y) * pull, r: held.r + (goal.r - held.r) * pull };

    const start = from ?? wake;
    const comes = from ? ease(grown / given.growing) : wake ? smooth(grown / 0.95) : 1;
    if (start && !filled) fill();
    let ball = stand.r * (1 + 0.006 * Math.sin(clock * 0.9));
    let [x, y] = [stand.x, stand.y];
    if (start) {
      ball = (start.r * 1.25) ** (1 - comes) * ball ** comes;
      [x, y] = [start.x + (x - start.x) * comes, start.y + (y - start.y) * comes];
    } else ball *= 1 - 0.5 * Math.exp(-5.5 * grown) * Math.cos(9 * grown);

    const part = opened < 0 ? 0 : clamp(opened / given.opening);
    const near = ease(part);
    // It takes a breath before it opens.
    if (opened > 0 && !still) ball *= 1 - 0.11 * Math.sin(Math.PI * clamp(opened / 0.42)) ** 2;
    ball *= ((Math.hypot(width, height) * 0.64) / ball) ** near;
    x += (width / 2 - x) * near;
    y += (height / 2 - y) * near;

    const formed = grown - (from ? given.growing : wake ? 0.95 : 0) * 0.7;
    const give = (0.62 * swing(formed) + 0.55 * swing(opened) + 0.006 * Math.sin(clock * 1.7)) * (1 - near) * (still ? 0 : 1);
    const glass = start ? smooth((comes - 0.3) / 0.6) : 1;
    // The mark is seen from above, the galaxy from the side.
    const [sink, roll] = from ? [1, 0] : wake ? [wake.sink, wake.roll] : [0.44, -0.35];
    const tilt = from ? smooth((comes - 0.08) / 0.85) : comes;
    const values: Record<string, number[]> = {
      size: [width, height],
      middle: [x, y],
      stretch: [1 + give, 1 - give],
      core: [start ? 1 : 0],
      ratio: [ratio],
      ball: [ball],
      clock: [clock],
      show: [still || from || kept ? 1 : smooth(grown / (wake ? 0.5 : 0.3))],
      near: [near],
      nearer: [ease(opened / 0.86)],
      cover: [from ? smooth((comes - 0.35) / 0.6) : 1],
      glass: [glass],
      mark: [from ? 1 - smooth((comes - 0.04) / 0.5) : 0],
      plain: [1.25],
      sink: [sink + (0.44 - sink) * tilt],
      roll: [roll + (-0.35 - roll) * tilt],
      turn: [clock * 0.11 + (from ? 1.1 * comes : 1.1)],
      seen: [seen ? smooth((part - 0.02) / 0.36) : 0],
      // Without a picture the page itself is seen in the ball.
      opening: [opened < 0 ? 0 : clamp(seen ? (opened - 0.44) / 0.62 : (opened - 0.12) / 0.8)],
    };
    gl.viewport(0, 0, canvas.width, canvas.height);
    for (const [name, value] of Object.entries(values)) {
      if (value.length > 1) gl.uniform2f(at(name), value[0] as number, value[1] as number);
      else gl.uniform1f(at(name), value[0] as number);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    removeEventListener('resize', again);
    removeEventListener('pagehide', keep);
    canvas.removeEventListener('webglcontextlost', stop);
    if (canvas.parentElement && opened < 0) canvas.parentElement.dataset.globe = 'plain';
    canvas.remove();
    for (const wait of waits.splice(0)) wait.then();
    if (window.orbisGlobe === globe) window.orbisGlobe = undefined;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  };
  const keep = () => {
    if (opened >= 0 || !canvas.isConnected) return;
    try {
      sessionStorage.setItem(given.kept, JSON.stringify({ at: Date.now(), clock, width: innerWidth, height: innerHeight, grown, from, wake }));
    } catch {
      // The next page starts with a ball of its own then.
    }
  };
  const needed = () => (from || wake ? programs : programs.slice(2));
  const compiled = () => needed().every((program) => !parallel || gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR));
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
      if (!kept && !compiled()) {
        frame = requestAnimationFrame(paint);
        return;
      }
      if (needed().some((program) => !gl.getProgramParameter(program, gl.LINK_STATUS))) return stop();
      prepare();
      ready = true;
    }
    const passed = last ? Math.min(0.05, (time - last) / 1000) : 0;
    last = time;
    clock += passed;
    grown += passed;
    if (opened >= 0) {
      if (source) {
        gl.activeTexture(gl.TEXTURE2);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        [seen, source] = [true, null];
      } else if (source === undefined && patience > 0) patience -= passed;
      else opened += passed;
    }
    try {
      draw(passed);
      if (opened >= 0) each?.(opened);
    } catch {
      return stop();
    }
    const due = waits.filter((wait) => opened >= wait.at);
    waits = waits.filter((wait) => !due.includes(wait));
    for (const wait of due) wait.then();
    if (!still && !stopped) frame = requestAnimationFrame(paint);
  };
  const again = () => {
    if (!frame && !stopped) frame = requestAnimationFrame(paint);
  };

  const globe: Globe = {
    canvas,
    place(element) {
      element.append(canvas);
      (element as HTMLElement).dataset.globe = 'live';
      if (!kept || ready) return again();
      // The page before showed this very picture, so the first one of this page is already it.
      cancelAnimationFrame(frame);
      paint(performance.now());
    },
    grow(mark) {
      [from, wake, grown, clock, last] = [mark, null, 0, 0, 0];
      again();
    },
    float(to) {
      host = to;
      again();
    },
    open(shown, then) {
      [opened, patience, each] = [0, 0.3, then];
      again();
      const take = (picture: TexImageSource | null) => {
        source = opened > 0 ? null : picture;
      };
      shown.then(take, () => take(null));
    },
    when(at, then) {
      const wait = { at, then };
      waits.push(wait);
      return () => {
        waits = waits.filter((other) => other !== wait);
      };
    },
    get opening() {
      return opened >= 0;
    },
    stop,
  };
  addEventListener('resize', again);
  addEventListener('pagehide', keep);
  canvas.addEventListener('webglcontextlost', stop);
  return globe;
}

const wanted = '[data-globe]';
/** A theme brings its own screen, and so does a restore that shows the Home of the page before. */
const others = ['data-orbis-theme', 'data-orbis-carried-home', 'data-orbis-reset-startup'];
function startGlobe(given: typeof names, draw: typeof drawGlobe, host: string, others: string[]) {
  try {
    const root = document.documentElement;
    const element = document.querySelector<HTMLElement>(host);
    if (!element || others.some((name) => root.hasAttribute(name)) || root.querySelector('[data-orbis-first-screen]')) return;
    element.dataset.globe = 'plain';
    window.orbisGlobe = matchMedia('(forced-colors: active)').matches ? null : draw(given);
    window.orbisGlobe?.place(element);
  } catch {
    window.orbisGlobe = null;
  }
}
export const globeBootstrap = `(${startGlobe.toString()})(${JSON.stringify(names)}, ${drawGlobe.toString()}, ${JSON.stringify(wanted)}, ${JSON.stringify(others)})`;

/** The one ball of this page. Null where there is no graphics chip for it. */
export function globe() {
  if (typeof window === 'undefined' || typeof matchMedia !== 'function') return null;
  if (window.orbisGlobe === undefined) {
    try {
      window.orbisGlobe = matchMedia('(forced-colors: active)').matches ? null : drawGlobe(names);
    } catch {
      window.orbisGlobe = null;
    }
  }
  return window.orbisGlobe ?? null;
}
/** The ball, if it is what this surface shows right now. */
export const globeOf = (surface: Element | null) => {
  const ball = typeof window === 'undefined' ? null : window.orbisGlobe;
  return ball && surface?.contains(ball.canvas) ? ball : null;
};
