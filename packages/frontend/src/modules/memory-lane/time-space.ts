import { spiralArm } from '@/components/orbis-logo/orbis-logo';

export type SpaceFrame = {
  /** How far the stars have come, how long their trails are and how bright they are. */
  go: number;
  trail: number;
  stars: number;
  /** From loose dust at 0 to the Orbis logo at 1. */
  form: number;
  /** The turn of the galaxy, which faces you, its distance and its light. At 0 the logo stands upright. */
  turn: number;
  distance: number;
  galaxy: number;
  core: number;
  near: number;
  /** Where the pointer looks, from -1 to 1. */
  look: readonly [number, number];
  /** The distance of every saved moment on the way. */
  moments: readonly number[];
};
type Colour = readonly [number, number, number];

export const MOST_MOMENTS = 8;
const TURN = Math.PI * 2;
const THIRD = TURN / 3;
/** Position, scatter, then size, light, kind (0 arm, 1 star, 2 haze, 3 disc) and place on the arm. */
const GRAIN = 10;
const TRAIL = 7;

function randoms() {
  let seed = 7;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  return { next, normal: () => Math.sqrt(-2 * Math.log(next() + 1e-9)) * Math.cos(TURN * next()) };
}

/** Points along one arm of the logo, from -1 to 1 around its centre. */
function armAt() {
  const [x0 = 0, y0 = 0, ...rest] = (spiralArm.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const points = [{ x: x0, y: y0, at: 0 }];
  let [x, y] = [x0, y0];
  for (let index = 0; index + 5 < rest.length; index += 6) {
    const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = rest.slice(index, index + 6);
    for (let step = 1; step <= 12; step++) {
      const t = step / 12;
      const u = 1 - t;
      const next = {
        x: u ** 3 * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t ** 3 * x3,
        y: u ** 3 * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t ** 3 * y3,
      };
      const last = points.at(-1) as { x: number; y: number; at: number };
      points.push({ ...next, at: last.at + Math.hypot(next.x - last.x, next.y - last.y) });
    }
    [x, y] = [x3, y3];
  }
  const length = points.at(-1)?.at ?? 0;
  return (along: number, angle: number) => {
    const wanted = along * length;
    let index = 1;
    while (index < points.length - 1 && (points[index]?.at ?? 0) < wanted) index++;
    const [a, b] = [points[index - 1], points[index]];
    if (!a || !b) return [0, 0] as const;
    const part = (wanted - a.at) / (b.at - a.at || 1);
    const [px, py] = [(a.x + (b.x - a.x) * part - 32) / 32, (a.y + (b.y - a.y) * part - 32) / 32];
    return [px * Math.cos(angle) - py * Math.sin(angle), px * Math.sin(angle) + py * Math.cos(angle)] as const;
  };
}

function galaxyGrains() {
  const { next, normal } = randoms();
  const arm = armAt();
  const out: number[] = [];
  for (let i = 0; i < 150; i++) {
    const along = next() ** 0.8;
    const [x, y] = arm(along, (i % 3) * THIRD);
    out.push(x, y, 0, normal(), normal(), normal() * 0.5, 46 + next() * 70, 0.02 + next() * 0.016, 2, along);
  }
  for (let i = 0; i < 17000; i++) {
    const along = next() ** 0.86;
    const [x, y] = arm(along, (i % 3) * THIRD);
    const bright = next() > 0.985;
    out.push(x, y, 0, normal(), normal(), normal());
    out.push(bright ? 6.5 + next() * 4 : 1.3 + next() * 2.1, bright ? 0.95 : 0.22 + next() * 0.5, next() < 0.16 ? 1 : 0, along);
  }
  for (let i = 0; i < 5200; i++) {
    const radius = next() ** 0.62 * 1.25;
    const angle = next() * TURN;
    out.push(Math.cos(angle) * radius, Math.sin(angle) * radius, 0, normal() * 0.4, normal() * 0.4, normal() * 0.7);
    out.push(1.1 + next() * 1.5, 0.1 + next() * 0.26, 3, radius);
  }
  for (let i = 0; i < 1500; i++) {
    const radius = Math.abs(normal()) * 0.075;
    const angle = next() * TURN;
    out.push(Math.cos(angle) * radius, Math.sin(angle) * radius, 0, 0, 0, normal() * 0.6, 1.5 + next() * 2.4, 0.35 + next() * 0.4, 1, 0);
  }
  return new Float32Array(out);
}

function starTrails() {
  const { next } = randoms();
  const out: number[] = [];
  for (let i = 0; i < 760; i++) {
    const star = [next() * TURN, 0.16 + next() ** 0.7 * 2.3, next(), 0.18 + next() * 0.6] as const;
    const hue = next();
    const light = star[3] * (hue > 0.8 ? 1.25 : 0.7);
    for (const [end, side] of [
      [0, -1],
      [0, 1],
      [1, -1],
      [0, 1],
      [1, 1],
      [1, -1],
    ] as const)
      out.push(star[0], star[1], star[2], light, hue, end, side);
  }
  return new Float32Array(out);
}

const HEAD =
  '#version 300 es\nprecision highp float;\nuniform vec2 fit;uniform vec2 look;uniform float unit;uniform vec3 mint,deep;const vec3 warm=vec3(1.,.87,.70);\n';

const GALAXY = [
  `layout(location=0)in vec3 p;layout(location=1)in vec3 g;layout(location=2)in vec4 q;
uniform float form,turn,dist,light;out vec4 c;out float soft;
void main(){
  bool haze=q.z>1.5&&q.z<2.5;
  // The arms gather from the core outwards, and what is still loose trails behind their turn.
  float whole=q.z>2.5?form:smoothstep(0.,1.,form*1.55-q.w*.55);
  float loose=mix(.23,.0125,whole)*(haze?1.5:1.);
  vec3 o=p+g*vec3(loose,loose,mix(.16,.004,whole));
  float a=turn-(1.-whole)*(.25+1.15*length(p.xy));
  o.xy=mat2(cos(a),sin(a),-sin(a),cos(a))*o.xy;
  float z=dist+o.z,k=1.15/max(z,.02);
  gl_Position=z<.04?vec4(9.):vec4((vec2(o.x,-o.y)*k+look*.035)*fit,0.,1.);
  gl_PointSize=min(q.x*pow(k/1.15*1.25,.8)*1.25,haze?260.:15.)*unit;
  float inner=smoothstep(.32,.0,length(p.xy));
  vec3 t=mix(q.z>.5&&q.z<1.5?warm:mint,warm,inner*.75);
  if(haze)t=mix(deep,warm,inner*.8);
  if(q.z>2.5)t=mix(deep,mint,.45);
  c=vec4(t,q.y*light*smoothstep(.05,.45,z)*(q.z>2.5?1.-form*.8:1.));
  soft=haze?1.:0.;
}`,
  `in vec4 c;in float soft;out vec4 o;
void main(){float r=length(gl_PointCoord-.5)*2.;o=vec4(c.rgb*c.a*(soft>.5?pow(max(0.,1.-r),1.8):smoothstep(1.,.15,r)),1.);}`,
] as const;

const STARS = [
  `layout(location=0)in vec4 p;layout(location=1)in vec3 q;uniform float go,trail,light;out vec4 c;out float side;
vec2 at(float z,float a){return vec2(cos(a),sin(a))*p.y/z+look*.05/z;}
void main(){
  float z=fract(p.z-go),near=.06+z*2.6,far=near+trail;
  vec2 a=at(near,p.x+near*.34),b=at(far,p.x+far*.34),way=normalize(a-b+vec2(1e-5));
  float w=.0012+.0016/near*.55;
  a+=way*w*.8;b-=way*w*.8;
  gl_Position=vec4((mix(a,b,q.y)+vec2(-way.y,way.x)*q.z*w)*fit,0.,1.);
  vec3 t=q.x<.25?warm:q.x<.6?mix(deep,mint,.6):mix(mint,vec3(1.),.4);
  c=vec4(t,p.w*smoothstep(1.,.7,z)*smoothstep(.0,.10,z)*(1.-q.y)*light);side=q.z;
}`,
  'in vec4 c;in float side;out vec4 o;void main(){o=vec4(c.rgb*c.a*smoothstep(1.,.2,abs(side)),1.);}',
] as const;

const MOMENTS = [
  `uniform float moments[${MOST_MOMENTS}];uniform float light;out float a;
void main(){
  float z=moments[gl_VertexID],i=float(gl_VertexID),angle=i*2.39996+.7,r=.34+.10*mod(i,3.);
  vec2 s=vec2(cos(angle),sin(angle))*r/max(z,.05)+look*.05/max(z,.05);
  gl_Position=z<.07?vec4(9.):vec4(s*fit,0.,1.);
  gl_PointSize=clamp(26./max(z,.05),14.,120.)*unit;
  a=light*smoothstep(2.6,1.5,z)*smoothstep(.07,.3,z);
}`,
  `in float a;out vec4 o;void main(){float r=length(gl_PointCoord-.5)*2.;
  o=vec4((mix(mint,vec3(1.),.6)*smoothstep(.20,.06,r)+mix(mint,warm,.35)*pow(max(0.,1.-r),2.6)*.42)*a,1.);}`,
] as const;

const BACK = [
  'layout(location=0)in vec2 p;out vec2 v;void main(){v=p*.5;gl_Position=vec4(p,0.,1.);}',
  `in vec2 v;out vec4 o;uniform float core,near;
float grain(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5);}
void main(){
  float r=length(v/fit-look*.017);
  vec3 k=mix(deep*.085,vec3(.006,.012,.014),smoothstep(0.,.95,r));
  k+=deep*.1*exp(-r*r*mix(16.,4.5,near));
  k+=warm*exp(-r*r/(core*core))*.62+mint*.85*exp(-r/(core*3.2))*.22;
  o=vec4(k+(grain(gl_FragCoord.xy)-.5)/255.,1.);
}`,
] as const;

type Program = { run: WebGLProgram; places: Map<string, WebGLUniformLocation | null>; shape: WebGLVertexArrayObject };

/** The flight as it is drawn: stars that pass by, and a galaxy that comes together as the Orbis logo. */
export class TimeSpace {
  private readonly gl: WebGL2RenderingContext;
  private readonly back: Program;
  private readonly stars: Program;
  private readonly moments: Program;
  private readonly galaxy: Program;
  private readonly grains: number;
  private readonly trails: number;
  private readonly mint: Colour;
  private readonly deep: Colour;
  private fit: readonly [number, number] = [1, 1];
  private unit = 1;

  /** Null where the browser cannot draw it. */
  static on(canvas: HTMLCanvasElement, tint: Colour) {
    try {
      const gl = canvas.getContext('webgl2', { alpha: false, antialias: true });
      return gl ? new TimeSpace(gl, tint) : null;
    } catch {
      return null;
    }
  }

  private constructor(gl: WebGL2RenderingContext, tint: Colour) {
    this.gl = gl;
    const most = Math.max(...tint, 0.01);
    const pure = tint.map((part) => part / most);
    this.mint = pure.map((part) => 0.65 * part + 0.3) as unknown as Colour;
    this.deep = pure.map((part) => 0.62 * part ** 3) as unknown as Colour;
    const grains = galaxyGrains();
    const trails = starTrails();
    this.grains = grains.length / GRAIN;
    this.trails = trails.length / TRAIL;
    this.back = this.program(BACK, new Float32Array([-1, -1, 3, -1, -1, 3]), [2]);
    this.stars = this.program(STARS, trails, [4, 3]);
    this.moments = this.program(MOMENTS, null, []);
    this.galaxy = this.program(GALAXY, grains, [3, 3, 4]);
    gl.blendFunc(gl.ONE, gl.ONE);
  }

  private program([vertex, fragment]: readonly [string, string], data: Float32Array<ArrayBuffer> | null, parts: number[]): Program {
    const { gl } = this;
    const run = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('The browser cannot draw the galaxy.');
      gl.shaderSource(shader, HEAD + source);
      gl.compileShader(shader);
      gl.attachShader(run, shader);
    }
    gl.linkProgram(run);
    if (!gl.getProgramParameter(run, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(run) ?? 'The galaxy could not be prepared.');
    const shape = gl.createVertexArray();
    gl.bindVertexArray(shape);
    if (data) {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      const stride = parts.reduce((sum, part) => sum + part, 0) * 4;
      let offset = 0;
      parts.forEach((part, at) => {
        gl.enableVertexAttribArray(at);
        gl.vertexAttribPointer(at, part, gl.FLOAT, false, stride, offset);
        offset += part * 4;
      });
    }
    return { run, places: new Map(), shape };
  }

  resize(width: number, height: number) {
    const { canvas } = this.gl;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    this.gl.viewport(0, 0, canvas.width, canvas.height);
    const size = height > width ? width * 1.25 : height;
    this.fit = [size / width, size / height];
    this.unit = (size * ratio) / 900;
  }

  private use(program: Program, look: readonly [number, number], values: Record<string, number | readonly number[]>) {
    const { gl } = this;
    gl.useProgram(program.run);
    gl.bindVertexArray(program.shape);
    const all = { fit: this.fit, look, unit: this.unit, mint: this.mint, deep: this.deep, ...values };
    for (const [name, value] of Object.entries(all)) {
      if (!program.places.has(name)) program.places.set(name, gl.getUniformLocation(program.run, name));
      const place = program.places.get(name) ?? null;
      if (typeof value === 'number') gl.uniform1f(place, value);
      else if (name === 'moments') gl.uniform1fv(place, value);
      else if (value.length === 2) gl.uniform2fv(place, value);
      else gl.uniform3fv(place, value);
    }
  }

  draw(frame: SpaceFrame) {
    const { gl } = this;
    const { look } = frame;
    gl.disable(gl.BLEND);
    this.use(this.back, look, { core: frame.core, near: frame.near });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.enable(gl.BLEND);
    if (frame.stars > 0) {
      this.use(this.stars, look, { go: frame.go, trail: frame.trail, light: frame.stars });
      gl.drawArrays(gl.TRIANGLES, 0, this.trails);
      if (frame.moments.length) {
        this.use(this.moments, look, { moments: frame.moments, light: frame.stars });
        gl.drawArrays(gl.POINTS, 0, frame.moments.length);
      }
    }
    if (frame.galaxy > 0) {
      const { form, turn, distance: dist, galaxy: light } = frame;
      this.use(this.galaxy, look, { form, turn, dist, light });
      gl.drawArrays(gl.POINTS, 0, this.grains);
    }
  }
}

/** The colour an element is painted in, whatever way the browser writes it down. */
export function paintedTint(element: Element): Colour {
  const written = getComputedStyle(element).color;
  const parts = (written.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).slice(0, 3).map(Number);
  if (parts.length < 3) return [0.53, 0.67, 0.63];
  return (written.startsWith('color(') ? parts : parts.map((part) => part / 255)) as unknown as Colour;
}
