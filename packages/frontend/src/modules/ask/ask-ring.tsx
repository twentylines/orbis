import { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { frameSeconds } from '@/desktop/spring';

const around = 60;
const vertex = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
/* One ring of light that follows the outline, with two brighter waves travelling round it. */
const fragment = `precision highp float;uniform vec2 r;uniform float t,f,p,d,c;uniform vec3 deep,mid,hot;
float box(vec2 q,vec2 b){vec2 e=abs(q)-b+c;return length(max(e,0.))+min(max(e.x,e.y),0.)-c;}
float way(vec2 q,vec2 b){vec2 i=b-c;float y=abs(q.y),arc=1.5707963*c;
if(q.x<-i.x)return y<=i.y?y:i.y+atan(y-i.y,-q.x-i.x)*c;
if(q.x<=i.x)return i.y+arc+q.x+i.x;
return y<=i.y?2.*i.y+2.*arc+2.*i.x-y:i.y+arc+2.*i.x+atan(q.x-i.x,y-i.y)*c;}
float near(float a,float b,float s){float k=abs(fract(a-b+.5)-.5);return exp(-k*k*s);}
void main(){vec2 q=gl_FragCoord.xy/d-r*.5;q.y=-q.y;vec2 b=r*.5-${around}.;float e=box(q,b),L=2.*(b.x-c)+2.*(b.y-c)+3.1415926*c;
float s=way(q,b)/L;float u=q.y<0.?s*.5:1.-s*.5;
float lit=smoothstep(f+.03,f-.16,s);float head=exp(-pow((s-f)*9.,2.))*step(.002,f)*step(f,1.06);
float turn=near(u,t*.34,34.)+.8*near(u,t*.34+.5,34.);
float a=lit*(p*(.4+turn*.9))+head*p*1.25;
float wide=1.9+1.1*clamp(a,0.,1.2);float core=smoothstep(wide+.9,wide-.9,abs(e+.4)*2.);
float o=max(e,0.),n=max(-e,0.);float g=e>0.?exp(-o/5.)*.46+exp(-o/16.)*.3:exp(-n/6.)*.36+exp(-n/14.)*.12;
float k=a*core+a*g;k*=smoothstep(0.,14.,min(min(q.x+r.x*.5,r.x*.5-q.x),min(q.y+r.y*.5,r.y*.5-q.y)));
vec3 col=mix(deep,mid,smoothstep(.05,.5,k));col=mix(col,hot,smoothstep(.62,1.3,k));float al=clamp(k,0.,1.);gl_FragColor=vec4(col*al,al);}`;

export function ringColour(value: string): [number, number, number] {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!context) return [0.66, 0.85, 0.71];
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
  return [red / 255, green / 255, blue / 255];
}

export function createRing(canvas: HTMLCanvasElement) {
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
  const places = { r: at('r'), t: at('t'), f: at('f'), p: at('p'), d: at('d'), c: at('c') };
  return {
    prepare() {
      const style = getComputedStyle(canvas);
      for (const name of ['deep', 'mid', 'hot']) gl.uniform3fv(at(name), ringColour(style.getPropertyValue(`--ask-ring-${name}`) || '#a8d8b4'));
    },
    draw(time: number, front: number, power: number, radius: number) {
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
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    clear() {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    dispose: () => gl.getExtension('WEBGL_lose_context')?.loseContext(),
  };
}

/** The light round whatever it is laid over. It runs only while `on`, and until it has faded out. */
export function AskRing({ on, radius }: { on: boolean; radius: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [plain, setPlain] = useState(false);
  const ring = useRef<ReturnType<typeof createRing>>(null);
  const state = useRef({ time: 0, front: 0, power: 0 });
  const wanted = useRef(on);
  wanted.current = on;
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
    const light = ring.current;
    if (!light) {
      setPlain(true);
      return;
    }
    if (on) {
      light.prepare();
      if (state.current.power < 0.02) Object.assign(state.current, { front: 0, power: 0 });
    }
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      const seconds = frameSeconds(now, last);
      last = now;
      const { current } = state;
      current.time += seconds;
      current.front += ((wanted.current ? 1.2 : current.front) - current.front) * Math.min(1, seconds * 5.2);
      current.power += ((wanted.current ? 0.92 : 0) - current.power) * Math.min(1, seconds * (wanted.current ? 10 : 2.6));
      if (!wanted.current && current.power * current.front < 0.004) {
        light.clear();
        return;
      }
      light.draw(current.time, current.front, current.power, radius);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [on, plain, radius]);
  return plain ? (
    <span className="ask-ring-plain" data-on={on || undefined} aria-hidden="true" />
  ) : (
    <span className="ask-ring" aria-hidden="true">
      <canvas ref={canvas} />
    </span>
  );
}
