import { prefersReducedMotion } from '@/desktop/motion-setting';
import { frameSeconds } from '@/desktop/spring';
import { ringColour } from './ask-ring';

const around = 72;
const vertex = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
/* The outline is measured from the middle of its top edge, where the field stands. Light leaves there both ways and meets at the bottom. */
const fragment = `precision highp float;uniform vec2 r,b;uniform float d,c,t,f,p,w,k,m,h;uniform vec3 deep,mid,hot,spark;
float tail(float at,float u,float L,float len){float e=fract(at-u)*L,o=L-e;return max(exp(-e/len),exp(-o/26.)*smoothstep(150.,0.,o))+exp(-min(e,o)*min(e,o)/420.)*.7;}
void main(){vec2 q=vec2(gl_FragCoord.x,r.y*d-gl_FragCoord.y)/d-${around}.-b;vec2 i=b-c;vec2 z=abs(q)-i;
float e=length(max(z,0.))+min(max(z.x,z.y),0.)-c;if(e<-64.){gl_FragColor=vec4(0.);return;}
float x=abs(q.x),arc=1.5707963*c,g;
if(q.y<-i.y)g=x<=i.x?x:i.x+atan(x-i.x,-i.y-q.y)*c;
else if(q.y<=i.y)g=i.x+arc+q.y+i.y;
else g=x>i.x?i.x+arc+2.*i.y+atan(q.y-i.y,x-i.x)*c:2.*i.x+2.*arc+2.*i.y-x;
float H=2.*i.x+2.*arc+2.*i.y,s=g/H,L=2.*H,u=q.x<0.?1.-s*.5:s*.5;
float n=.5+.5*sin(g*.043-t*6.1)*sin(g*.0187+t*3.7);
float lit=smoothstep(f+.02,f-.12,s),head=exp(-pow((s-f)*H/70.,2.))*step(.001,f)*step(f,1.12);
float one=h/L,run=tail(one,u,L,340.)+tail(one+.5,u,L,340.),back=tail(one*.62,1.-u,L,150.);
float a=lit*(p*.42+w*(.1+.2*n+run*.95+back*.3))+head*1.5+m*exp(-pow((1.-s)*H/170.,2.))*1.5+k*lit*(.45+.55*n);
float wide=1.5+2.*clamp(a,0.,1.5),core=smoothstep(wide*.5+.75,wide*.5-.75,abs(e+.4));
float o=max(e,0.),v=max(-e,0.),power=.55+.45*w+k*.3;
float glow=e>0.?(exp(-o/5.)*.5+exp(-o/18.)*.34*power+exp(-o/40.)*.13*w):(exp(-v/6.)*.4+exp(-v/22.)*.2*power);
float l=a*core+a*glow;vec2 y=gl_FragCoord.xy/d;l*=smoothstep(0.,16.,min(min(y.x,r.x-y.x),min(y.y,r.y-y.y)));
vec3 col=mix(deep,mid,smoothstep(.04,.5,l));col=mix(col,spark,w*n*.55*(1.-smoothstep(.5,1.1,l)));col=mix(col,hot,smoothstep(.55,1.25,l));
float al=clamp(l,0.,1.);gl_FragColor=vec4(col*al,al);}`;

const names = ['r', 'b', 'd', 'c', 't', 'f', 'p', 'w', 'k', 'm', 'h', 'deep', 'mid', 'hot', 'spark'] as const;

function createLight(canvas: HTMLCanvasElement) {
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
  gl.enable(gl.SCISSOR_TEST);
  const at = Object.fromEntries(names.map((name) => [name, gl.getUniformLocation(program, name)])) as Record<
    (typeof names)[number],
    WebGLUniformLocation | null
  >;
  return { gl, at };
}

type Mode = 'off' | 'rest' | 'work';
export type RingBox = { left: number; top: number; width: number; height: number; radius: number };

/** The ring of light round the bar and everything that grows out of it. It stands still, and costs nothing, until something happens. */
export class ChargedRing {
  readonly element = document.createElement('span');
  private readonly canvas = document.createElement('canvas');
  private light: ReturnType<typeof createLight> | undefined;
  private mode: Mode = 'off';
  private box: RingBox = { left: 0, top: 0, width: 0, height: 0, radius: 20 };
  private size = { width: 0, height: 0, sharp: 1 };
  private frame = 0;
  private last = 0;
  private time = 0;
  private front = 0;
  private rim = 0;
  private work = 0;
  private kicked = 0;
  private meet = 0;
  private way = 0;

  constructor() {
    this.element.className = 'charged-ring';
    this.element.setAttribute('aria-hidden', 'true');
    this.element.append(this.canvas);
  }

  /** The largest room it can need, so that growing never makes a new picture. */
  resize(width: number, height: number) {
    const sharp = Math.min(2, window.devicePixelRatio || 1);
    const [wide, high] = [width + around * 2, height + around * 2];
    if (this.size.width === wide && this.size.height === high && this.size.sharp === sharp) return;
    this.size = { width: wide, height: high, sharp };
    this.canvas.width = Math.round(wide * sharp);
    this.canvas.height = Math.round(high * sharp);
    this.canvas.style.cssText = `left:${-around}px;top:${-around}px;width:${wide}px;height:${high}px`;
    this.light?.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  shape(box: RingBox) {
    this.box = box;
    this.element.style.translate = `${box.left}px ${box.top}px`;
    if (this.light === null) {
      this.element.style.width = `${box.width}px`;
      this.element.style.height = `${box.height}px`;
      this.element.style.borderRadius = `${box.radius}px`;
    } else this.draw();
  }

  shine(mode: Mode) {
    if (mode === this.mode) return;
    const before = this.mode;
    this.mode = mode;
    if (mode !== 'off') this.prepare();
    this.element.dataset.mode = mode;
    if (!this.light) return;
    if (before === 'off' && this.rim + this.work < 0.02) this.front = this.meet = this.kicked = 0;
    if (before === 'work' && mode === 'rest') {
      this.kick(1.1);
      this.meet = 0.9;
    }
    this.wake();
  }

  kick(power: number) {
    if (this.mode === 'off' || !this.light) return;
    this.kicked = Math.min(1.4, Math.max(this.kicked, power));
    this.wake();
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.light?.gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.light = undefined;
    this.element.remove();
  }

  private prepare() {
    const still = prefersReducedMotion();
    if (this.light && still) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.light.gl.getExtension('WEBGL_lose_context')?.loseContext();
      this.light = null;
    }
    if (this.light === undefined) this.light = still ? null : createLight(this.canvas);
    if (!this.light) {
      this.light = null;
      this.canvas.remove();
      this.element.classList.add('charged-ring-plain');
      this.shape(this.box);
      return;
    }
    const { gl, at } = this.light;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    const style = getComputedStyle(this.element);
    for (const name of ['deep', 'mid', 'hot', 'spark'] as const)
      gl.uniform3fv(at[name], ringColour(style.getPropertyValue(`--ask-ring-${name}`) || '#a8d8b4'));
  }

  private wake() {
    if (this.frame) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number) => {
    const seconds = frameSeconds(now, this.last);
    this.last = now;
    const { mode } = this;
    const near = (value: number, target: number, speed: number) => value + (target - value) * Math.min(1, seconds * speed);
    this.time += seconds;
    this.way += seconds * (260 + 900 * this.work);
    if (mode !== 'off' && this.front < 1.3) {
      const before = this.front;
      this.front = Math.min(1.3, this.front + seconds * (0.7 + (1.3 - this.front) * 2.6));
      if (before < 1 && this.front >= 1) this.meet = 1;
    }
    this.rim = near(this.rim, mode === 'off' ? 0 : 1, mode === 'off' ? 9 : 7);
    this.work = near(this.work, mode === 'work' ? 1 : 0, mode === 'work' ? 6 : 3.4);
    this.kicked = near(this.kicked, 0, 4.2);
    this.meet = near(this.meet, 0, 4.4);
    const quiet = this.work < 0.004 && this.kicked < 0.004 && this.meet < 0.004;
    if (quiet && mode === 'off' && this.rim < 0.006) {
      this.rim = this.front = this.work = 0;
      this.clear();
      this.frame = 0;
      return;
    }
    const isStill = quiet && mode === 'rest' && this.front >= 1.3 && this.rim > 0.994;
    if (isStill) this.work = this.kicked = this.meet = 0;
    this.draw();
    this.frame = isStill ? 0 : requestAnimationFrame(this.tick);
  };

  private clear() {
    if (!this.light) return;
    const { gl } = this.light;
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
  }

  private draw() {
    if (!this.light || this.rim < 0.001 || !this.size.width) return;
    const { gl, at } = this.light;
    const { width, height, radius } = this.box;
    const { sharp } = this.size;
    this.clear();
    const high = Math.min(this.canvas.height, Math.ceil((height + around * 2) * sharp));
    gl.scissor(0, this.canvas.height - high, this.canvas.width, high);
    gl.uniform2f(at.r, width + around * 2, this.size.height);
    gl.uniform2f(at.b, width / 2, height / 2);
    gl.uniform1f(at.d, sharp);
    gl.uniform1f(at.c, Math.min(radius, height / 2));
    gl.uniform1f(at.t, this.time);
    gl.uniform1f(at.f, this.front);
    gl.uniform1f(at.p, this.rim);
    gl.uniform1f(at.w, this.work * this.rim);
    gl.uniform1f(at.k, this.kicked);
    gl.uniform1f(at.m, this.meet);
    gl.uniform1f(at.h, this.way);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
