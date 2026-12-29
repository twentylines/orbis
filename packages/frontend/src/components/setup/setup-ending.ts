import { fixedChance, markPoints, paintSetup, scatter } from './setup-dots';

const least = 3.45;
const whole = 2 * Math.PI;
const third = whole / 3;
const ease = (value: number) => {
  const x = Math.max(0, Math.min(1, value));
  return x * x * x * (x * (x * 6 - 15) + 10);
};
/** When the mark opens Home, and when its last dots are gone. */
const opens = 0.36;
const lands = 1;
const ends = 1.55;

const dotShader = `attribute vec2 a,m;attribute vec4 q;attribute vec3 ca;attribute float w;
uniform vec2 res,ctr,ctz;uniform float T,R,Rz,rot,turn,dpr,hold;uniform vec3 ac;varying vec4 v;
float io(float x){x=clamp(x,0.,1.);return x*x*x*(x*(x*6.-15.)+10.);}
void main(){
float e1=io((T-q.z*.6)/1.55),e2=io((T-hold-pow(q.w,4.)*.2)/1.02);
float br=1.+.012*sin(T*1.1+q.x*40.);vec2 A=a-ctr;float ra=length(A),ta=atan(A.y,A.x);
float Rn=mix(R,Rz,e2),far=step(1.02,m.x)*e2,rd=mix(ra,Rn*mix(m.x,min(m.x,.9),e2)*mix(br,1.,e2),e1),an=ta+(w+rot)*e1+turn*e2;
vec2 d=ctz-ctr,n=vec2(-d.y,d.x)*-.085*sin(3.14159*e2),c0=ctr+d*e2+n,p=c0+rd*vec2(cos(an),sin(an));
float tw=.86+.14*sin(T*1.7+q.x*60.),ri=clamp(m.x,0.,1.);
vec3 mk=mix(ac*mix(1.,.72,ri),vec3(1.),pow(fract(q.x*7.31),2.2)*.75+.5*(1.-ri)*(1.-ri));
float k=max(ca.r,max(ca.g,ca.b))-min(ca.r,min(ca.g,ca.b));mk=mix(mk,mix(ca,vec3(1.),.25),k*.55);
vec3 c=mix(mix(ca,mk,e1),vec3(.93,.96,.945),e2*.85);
float al=mix(.95,q.y,e1)*tw*smoothstep(0.,.16,T)*mix(1.,.2,e2*e2)*(1.-far)*(1.-smoothstep(hold+1.16,hold+1.42,T));
float sz=mix(1.4,.62+.95*pow(fract(q.x*3.7),2.)*q.y+1.25*step(.988,q.x)*(1.-e2),e1)*mix(1.,.62,e2);
gl_Position=vec4((p/res*2.-1.)*vec2(1.,-1.),0.,1.);gl_PointSize=max(1.,sz*dpr*2.2);v=vec4(c,al);}`;
const dotPaint = `precision mediump float;varying vec4 v;
void main(){float d=length(gl_PointCoord-.5)*2.;float a=smoothstep(1.,.38,d)*.92+pow(max(0.,1.-d),2.)*.25;a*=v.a;gl_FragColor=vec4(v.rgb*a,a*.45);}`;
const glowShader = `attribute vec2 a;uniform vec2 res,ctr;uniform float R;varying vec2 u;
void main(){u=a;vec2 p=ctr+a*R;gl_Position=vec4((p/res*2.-1.)*vec2(1.,-1.),0.,1.);}`;
const glowPaint = `precision highp float;varying vec2 u;uniform vec3 ac;uniform float k;
void main(){float d=length(u);if(d>1.)discard;float h=pow(1.-d,3.)*.5,c=exp(-d*d*900.)*.85+exp(-d*d*70.)*.34;
float n=fract(sin(dot(gl_FragCoord.xy,vec2(12.98,78.23)))*43758.5)/255.;
vec3 o=(ac*h+mix(ac,vec3(1.),.8)*c)*k;gl_FragColor=vec4(o+n*k,(h*.3+c*.6)*k);}`;

function program(gl: WebGLRenderingContext, vertex: string, fragment: string) {
  const made = gl.createProgram();
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(kind);
    if (!shader || !made) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(made, shader);
  }
  if (!made) return null;
  gl.linkProgram(made);
  return gl.getProgramParameter(made, gl.LINK_STATUS) ? made : null;
}

const vivid = (hex: string) => {
  const parts = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255);
  const high = Math.max(...parts);
  const low = Math.min(...parts);
  const strength = high - low < 0.06 ? 1 : Math.min(2.4, 0.46 / (high - low));
  return parts.map((part) => Math.max(0, Math.min(1, 0.7 + (part - (high + low) / 2) * strength)));
};

export type Landing = { logo: DOMRect; open: (x: number, y: number) => void; land: () => void };
export type Ending = {
  /** Lets the mark fly to its place. Until then it turns slowly, however long the server needs. */
  land: (landing: Landing) => Promise<void>;
  stop: () => void;
};

/** The setup falls apart into dots, and they form the Orbis mark. Nothing where the browser cannot draw it. */
export function startEnding(host: HTMLElement, parts: HTMLElement[], look: { theme: string; tint: string }, name: HTMLElement): Ending | null {
  const width = innerWidth;
  const height = innerHeight;
  const small = width < 700;
  const canvas = document.createElement('canvas');
  canvas.className = 'setup-dots';
  const density = Math.min(2, Math.max(1, devicePixelRatio || 1));
  canvas.width = width * density;
  canvas.height = height * density;
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false });
  const dots = gl && program(gl, dotShader, dotPaint);
  const glow = gl && program(gl, glowShader, glowPaint);
  const picture = dots && glow && paintSetup(parts, look.tint);
  if (!gl || !dots || !glow || !picture) return null;

  const chance = fixedChance();
  const count = small ? 9000 : 17000;
  const x = width / 2;
  const y = height / 2 - (small ? 24 : 26);
  const radius = small ? 122 : Math.min(196, height * 0.26);
  const angle = ([left, top]: readonly number[]) => Math.atan2((top ?? 0) - y, (left ?? 0) - x);
  const around = (value: number) => (((value + Math.PI) % whole) + whole) % whole;
  const from = scatter(picture, count, chance).sort((a, b) => angle(a) - angle(b));
  const to = markPoints(count, chance)
    .map((point): typeof point => [point[0], around(point[1]) - Math.PI, point[2], point[3]])
    .sort((a, b) => a[1] - b[1]);
  const shift = Math.floor(count * 0.42);
  const reach = Math.hypot(x, y);
  const fields = 12;
  const values = new Float32Array(count * fields);
  for (let index = 0; index < count; index++) {
    const start = from[(index - shift + count) % count];
    const mark = to[index];
    if (!start || !mark) continue;
    values.set(
      [
        start[0],
        start[1],
        mark[0],
        mark[1],
        chance(),
        mark[3],
        Math.min(1, (Math.hypot(start[0] - x, start[1] - y) / reach) * 0.7 + chance() * 0.3),
        Math.min(1, mark[0]) * 0.55 + chance() * 0.45,
        start[2],
        start[3],
        start[4],
        mark[1] - angle(start) + (index < shift ? whole : 0),
      ],
      index * fields,
    );
  }
  const points = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, points);
  gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
  const plane = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, plane);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.viewport(0, 0, canvas.width, canvas.height);
  const colour = vivid(look.theme);
  const places = new Map<string, WebGLUniformLocation | null>();
  const set = (made: WebGLProgram, field: string, ...numbers: number[]) => {
    const key = `${made === dots ? 'dots' : 'glow'} ${field}`;
    if (!places.has(key)) places.set(key, gl.getUniformLocation(made, field));
    const place = places.get(key) ?? null;
    const [one = 0, two = 0, three = 0] = numbers;
    if (numbers.length === 1) gl.uniform1f(place, one);
    else if (numbers.length === 2) gl.uniform2f(place, one, two);
    else gl.uniform3f(place, one, two, three);
  };
  const paintWith = (made: WebGLProgram) => {
    // biome-ignore lint/correctness/useHookAtTopLevel: This is WebGL, not React.
    gl.useProgram(made);
  };
  const feed = (made: WebGLProgram, layout: [string, number][], stride: number) => {
    let offset = 0;
    for (const [field, size] of layout) {
      const at = gl.getAttribLocation(made, field);
      if (at >= 0) {
        gl.enableVertexAttribArray(at);
        gl.vertexAttribPointer(at, size, gl.FLOAT, false, stride, offset);
      }
      offset += size * 4;
    }
  };

  name.style.top = `${y + radius * 1.44}px`;
  host.append(canvas);
  let frame = 0;
  let began = 0;
  let hold = Number.POSITIVE_INFINITY;
  let turn = third;
  let landing: Landing | null = null;
  let finished: (() => void) | undefined;
  let stage = 0;
  const speed = 0.16;
  const stop = () => {
    cancelAnimationFrame(frame);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    canvas.remove();
    delete name.dataset.shown;
  };
  const step = (now: number) => {
    began ||= now;
    const time = (now - began) / 1000;
    const rotation = (Math.min(time, hold) - least) * speed;
    if (landing && hold === Number.POSITIVE_INFINITY && time >= least) {
      hold = time;
      // The mark looks the same after every third of a turn, so it always ends upright.
      const rest = Math.ceil(rotation / third - 0.001) * third - rotation;
      turn = rest < 1.2 ? rest + third : rest;
    }
    if (stage < 1 && time > 1.9) {
      stage = 1;
      name.dataset.shown = '';
    }
    if (landing && time >= hold) {
      if (stage < 2) {
        stage = 2;
        delete name.dataset.shown;
      }
      if (stage < 3 && time > hold + opens) {
        stage = 3;
        landing.open(x, y);
      }
      if (stage < 4 && time > hold + lands) {
        stage = 4;
        landing.land();
      }
    }
    const targetX = landing ? landing.logo.x + landing.logo.width / 2 : x;
    const targetY = landing ? landing.logo.y + landing.logo.height / 2 : y;
    const end = landing ? (landing.logo.width / 64) * 28 : radius;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const flown = ease((time - hold) / 1.02);
    const shine = ease((time - 0.75) / 1.3) * (1 - 0.35 * flown) * (1 - ease((time - hold - 0.92) / 0.3));
    if (shine > 0.001) {
      const left = targetX - x;
      const top = targetY - y;
      const bow = -0.085 * Math.sin(Math.PI * flown);
      paintWith(glow);
      gl.bindBuffer(gl.ARRAY_BUFFER, plane);
      feed(glow, [['a', 2]], 0);
      set(glow, 'res', width, height);
      set(glow, 'ctr', x + left * flown - top * bow, y + top * flown + left * bow);
      set(glow, 'R', (radius + (end - radius) * flown) * 1.9);
      set(glow, 'ac', ...colour);
      set(glow, 'k', shine);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    paintWith(dots);
    gl.bindBuffer(gl.ARRAY_BUFFER, points);
    feed(
      dots,
      [
        ['a', 2],
        ['m', 2],
        ['q', 4],
        ['ca', 3],
        ['w', 1],
      ],
      fields * 4,
    );
    set(dots, 'res', width, height);
    set(dots, 'ctr', x, y);
    set(dots, 'ctz', targetX, targetY);
    set(dots, 'T', time);
    set(dots, 'R', radius);
    set(dots, 'Rz', end);
    set(dots, 'rot', rotation);
    set(dots, 'turn', turn);
    set(dots, 'dpr', density);
    set(dots, 'hold', Math.min(hold, 1e6));
    set(dots, 'ac', ...colour);
    gl.drawArrays(gl.POINTS, 0, count);
    if (time < hold + ends) frame = requestAnimationFrame(step);
    else {
      stop();
      finished?.();
    }
  };
  frame = requestAnimationFrame(step);
  return {
    land: (target) =>
      new Promise((resolve) => {
        landing = target;
        finished = resolve;
      }),
    stop,
  };
}
