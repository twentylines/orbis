import { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { frameSeconds } from '@/desktop/spring';

export type RingState = 'works' | 'waits';
export type RingPulse = { kind: 'done' | 'failed'; id: number };

const around = 84;
const vertex = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
/* One ring of light that follows the outline, with two brighter waves travelling round it. It can keep to the ends and bleed outwards. */
const fragment = `precision highp float;uniform vec2 r;uniform float t,f,p,d,c,v,s0,g0,w;uniform vec3 deep,mid,hot;
float box(vec2 q,vec2 b){vec2 e=abs(q)-b+c;return length(max(e,0.))+min(max(e.x,e.y),0.)-c;}
float way(vec2 q,vec2 b){vec2 i=b-c;float y=abs(q.y),arc=1.5707963*c;
if(q.x<-i.x)return y<=i.y?y:i.y+atan(y-i.y,-q.x-i.x)*c;
if(q.x<=i.x)return i.y+arc+q.x+i.x;
return y<=i.y?2.*i.y+2.*arc+2.*i.x-y:i.y+arc+2.*i.x+atan(q.x-i.x,y-i.y)*c;}
float near(float a,float b,float s){float k=abs(fract(a-b+.5)-.5);return exp(-k*k*s);}
void main(){vec2 q=gl_FragCoord.xy/d-r*.5;q.y=-q.y;vec2 b=r*.5-${around}.;float e=box(q,b),L=2.*(b.x-c)+2.*(b.y-c)+3.1415926*c;
float s=way(q,b)/L;float u=q.y<0.?s*.5:1.-s*.5;
float lit=smoothstep(f+.03,f-.16,s);float head=exp(-pow((s-f)*9.,2.))*step(.002,f)*step(f,1.06);
float turn=v*(near(u,t*.34,34.)+.8*near(u,t*.34+.5,34.));
float reach=min(150.,b.x*.5),ends=mix(1.,smoothstep(b.x-reach,b.x-8.,abs(q.x)),s0);
float a=(lit*(p*(.4+turn*.9))+head*p*1.25)*ends;float spill=g0*ends*lit;
float wide=1.9+1.1*clamp(a,0.,1.2);float core=smoothstep(wide+.9,wide-.9,abs(e+.4)*2.);
float o=max(e,0.),n=max(-e,0.);float g=e>0.?exp(-o/5.)*.46+exp(-o/16.)*.3:exp(-n/6.)*.36+exp(-n/14.)*.12;
float far=spill*(e>0.?exp(-o/w):exp(-n/(w*.8))*.6);
float k=a*core+a*g+far*.62;k*=smoothstep(0.,14.,min(min(q.x+r.x*.5,r.x*.5-q.x),min(q.y+r.y*.5,r.y*.5-q.y)));
vec3 col=mix(deep,mid,smoothstep(.05,.5,k));col=mix(col,mid,clamp(far*1.6,0.,1.)*.8);col=mix(col,hot,smoothstep(.62,1.3,k)*(1.-.55*min(g0,1.)));float al=clamp(k,0.,1.);gl_FragColor=vec4(col*al,al);}`;

type Colour = [number, number, number];
type Tone = 'calm' | 'waits' | 'done' | 'failed';
const tonesOf: [Tone, string][] = [
  ['calm', '--desktop-accent'],
  ['waits', '--desktop-accent'],
  ['done', '--desktop-positive'],
  ['failed', '--desktop-negative'],
];
const chromas = { waits: 0, done: 0.52, failed: 0.74 };
const black: Colour = [0, 0, 0];
const white: Colour = [1, 1, 1];
const mix = (from: Colour, to: Colour, share: number) => from.map((part, index) => part + ((to[index] ?? 0) - part) * share) as Colour;

/** A wide glow needs a colour that is light enough to shine and stronger than the same colour in a text. */
const glowing = (from: Colour, chroma: number) => {
  const grey = (from[0] + from[1] + from[2]) / 3;
  const strength = Math.max(1, chroma / Math.max(0.05, Math.max(...from) - Math.min(...from)));
  return from.map((part) => Math.min(1, Math.max(0, 0.54 + (part - grey) * strength))) as Colour;
};

const still = { time: 0, front: 0, power: 0, sides: 0, bleed: 0, width: 14, travel: 1, done: 0, failed: 0 };
type Light = typeof still;

/** How long an end is shown, in seconds. */
export const pulseLasts = { done: 1.9, failed: 1.35 };
const ease = (from: number, to: number, at: number) => {
  const share = Math.min(1, Math.max(0, (at - from) / (to - from)));
  return share * share * (3 - 2 * share);
};

/** Moves the light towards what it shows now. `since` is how long ago an end was reported. */
export function moveLight(light: Light, seconds: number, state: RingState | undefined, end?: { kind: RingPulse['kind']; since: number }) {
  const near = (from: number, to: number, speed: number) => from + (to - from) * Math.min(1, seconds * speed);
  const pulse = end && end.since < pulseLasts[end.kind] ? end : undefined;
  const lasts = pulse ? pulseLasts[pulse.kind] : 0;
  const fade = pulse ? 1 - ease(lasts * 0.35, lasts, pulse.since) : 0;
  const isOn = state !== undefined || pulse !== undefined;
  light.time += seconds;
  // Without a ring to begin with, the ends light up where they are instead of being drawn round.
  if (light.power < 0.02 && (pulse || state === 'waits')) light.front = 1.2;
  if (light.power < 0.02 && !pulse) light.sides = state === 'waits' ? 1 : 0;
  light.front = near(light.front, isOn ? 1.2 : light.front, 5.2);
  const breath = 0.5 - 0.5 * Math.cos(light.time * 1.9);
  if (pulse) {
    light.power = near(light.power, state ? 0.5 + 0.5 * fade : 1.05 * fade, 14);
    light.bleed = near(light.bleed, fade, pulse.since < 0.4 ? 9 : 12);
    light.width = near(light.width, 12 + 22 * ease(0, lasts, pulse.since), 8);
  } else {
    light.power = near(light.power, state === 'works' ? 0.92 : state === 'waits' ? 0.8 + 0.3 * breath : 0, isOn ? 10 : 2.6);
    light.bleed = near(light.bleed, state === 'waits' ? 0.7 + 0.5 * breath : 0, state === 'waits' ? 5 : 3.4);
    light.width = near(light.width, state === 'waits' ? 17 + 11 * breath : 14, 4);
  }
  // An end drains out at both sides. While Orbis goes on, the ring stays whole.
  const drained = pulse ? ease(lasts * 0.25, lasts, pulse.since) : light.sides;
  light.sides = near(light.sides, state === 'works' ? 0 : state === 'waits' ? 1 : drained, 5);
  light.travel = near(light.travel, state === 'works' && !pulse ? 1 : 0, 4);
  light.done = near(light.done, pulse?.kind === 'done' ? 1 : isOn ? 0 : light.done, 9);
  light.failed = near(light.failed, pulse?.kind === 'failed' ? (state ? fade : 1) : isOn ? 0 : light.failed, 12);
  return isOn || light.power * light.front >= 0.004;
}

function colour(value: string): Colour {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!context) return [0.66, 0.85, 0.71];
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
  return [red / 255, green / 255, blue / 255];
}

function createRing(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(kind);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  // biome-ignore lint/correctness/useHookAtTopLevel: This belongs to WebGL, not to React.
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, 'a');
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
  const at = (name: string) => gl.getUniformLocation(program, name);
  const names = ['r', 't', 'f', 'p', 'd', 'c', 'v', 's0', 'g0', 'w', 'deep', 'mid', 'hot'] as const;
  const places = Object.fromEntries(names.map((name) => [name, at(name)])) as Record<(typeof names)[number], WebGLUniformLocation | null>;
  const tones: Record<Tone, Colour> = { calm: [0, 0, 0], waits: [0, 0, 0], done: [0, 0, 0], failed: [0, 0, 0] };
  return {
    prepare() {
      const style = getComputedStyle(canvas);
      for (const [tone, name] of tonesOf) {
        const plain = colour(style.getPropertyValue(name) || '#a8d8b4');
        tones[tone] = tone === 'calm' ? plain : glowing(plain, chromas[tone]);
      }
    },
    draw({ time, front, power, sides, bleed, width: wide, travel, done, failed }: Light, radius: number) {
      const sharp = Math.min(2, window.devicePixelRatio || 1);
      const width = Math.round(canvas.clientWidth * sharp);
      const height = Math.round(canvas.clientHeight * sharp);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
      gl.uniform2f(places.r, width / sharp, height / sharp);
      gl.uniform1f(places.d, sharp);
      gl.uniform1f(places.t, time);
      gl.uniform1f(places.f, front);
      gl.uniform1f(places.p, power);
      gl.uniform1f(places.c, radius);
      gl.uniform1f(places.v, travel);
      gl.uniform1f(places.s0, sides);
      gl.uniform1f(places.g0, bleed);
      gl.uniform1f(places.w, wide);
      const tint = mix(mix(mix(tones.calm, tones.waits, sides), tones.done, done), tones.failed, failed);
      gl.uniform3fv(places.deep, mix(tint, black, 0.28));
      gl.uniform3fv(places.mid, mix(tint, white, 0.22 - 0.16 * failed));
      gl.uniform3fv(places.hot, mix(tint, white, 0.94));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    clear() {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    dispose: () => gl.getExtension('WEBGL_lose_context')?.loseContext(),
  };
}

/** The light round whatever it is laid over: all the way while Orbis works, at the ends while it waits, and once more when that ends. */
export function AskRing({ state, pulse, radius }: { state?: RingState; pulse?: RingPulse; radius: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [plain, setPlain] = useState(false);
  const ring = useRef<ReturnType<typeof createRing>>(null);
  const light = useRef<Light>({ ...still });
  const wanted = useRef({ state, pulse, since: 0 });
  if (wanted.current.pulse?.id !== pulse?.id) wanted.current.since = performance.now();
  Object.assign(wanted.current, { state, pulse });
  const on = state !== undefined || pulse !== undefined;
  useEffect(
    () => () => {
      ring.current?.dispose();
      ring.current = null;
    },
    [],
  );
  useEffect(() => {
    if (plain || (!on && !ring.current)) return;
    if (prefersReducedMotion()) {
      setPlain(true);
      return;
    }
    if (!ring.current && canvas.current) ring.current = createRing(canvas.current);
    const drawn = ring.current;
    if (!drawn) {
      setPlain(true);
      return;
    }
    if (on) {
      drawn.prepare();
      if (light.current.power < 0.02) light.current = { ...still };
    }
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const seconds = frameSeconds(now, last);
      last = now;
      const { state: shows, pulse: end, since } = wanted.current;
      if (!moveLight(light.current, seconds, shows, end && { kind: end.kind, since: (now - since) / 1000 })) {
        drawn.clear();
        return;
      }
      drawn.draw(light.current, radius);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [on, plain, radius]);
  return plain ? (
    <span className="ask-ring-plain" data-shows={pulse?.kind ?? state} aria-hidden="true" />
  ) : (
    <span className="ask-ring" aria-hidden="true">
      <canvas ref={canvas} />
    </span>
  );
}
