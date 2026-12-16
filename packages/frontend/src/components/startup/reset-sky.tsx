import { useEffect, useLayoutEffect, useRef } from 'react';
import { minimumResetSkyDuration, resetParticleTime, resetSkyDuration, startResetSky } from './reset-startup';
import { prefersReducedMotion } from '@/desktop/motion-setting';

// A folded veil of light. Sample the same surface for the bloom, fine
// filaments and drifting fragments, so the light unravels with the fabric.
const vertex = `#version 300 es
precision highp float;
uniform vec2 viewport;
uniform float time;
uniform float motion;
out vec3 light;
out float focus;
out vec2 streak;

float random(inout uint seed) {
  seed = seed * 747796405u + 2891336453u;
  uint word = ((seed >> ((seed >> 28u) + 4u)) ^ seed) * 277803737u;
  return float((word >> 22u) ^ word) / 4294967296.;
}

void main() {
  uint seed = uint(gl_VertexID);
  float u = random(seed), v = random(seed), w = random(seed);
  float span = min(viewport.x, viewport.y);
  float scale = clamp(span / 850., .65, 1.65);
  float grain = random(seed);
  float scatter = random(seed);
  focus = 1.;
  streak = vec2(0.);
  if (gl_VertexID < 1600) {
    float approach = 1.-smoothstep(.02,.22+.18*scatter,time);
    float retreat = smoothstep(.48+.24*scatter,.95,time);
    float size = 1.-approach-retreat;
    gl_Position = vec4((vec2(u,v)*2.-1.)*(1.+.32*approach+.14*time*w+.65*retreat), 0., 1.);
    gl_PointSize = max(1., (.9 + 3.1*pow(w,10.))*scale*size);
    light = vec3(.66,.78,1.) * (.14+.7*grain)*size;
    return;
  }

  // Neighbours share a fracture front, but the embers have individual
  // lifetimes. The last spark expires before the canvas is removed.
  float a = 6.283185*u;
  float thread = floor(96.*v)/96.-.5;
  float strand = sin(38.*thread+3.*a);
  float launch = .12*(.5-.5*cos(2.*a+1.1))+.034*(1.+strand)+.05*scatter;
  float cracks = sin(13.*a+strand)+.5*sin(37.*a+6.*thread);
  float release = .47+.099*(1.+sin(2.*a-.4))+.021*(1.-strand)+.019*(1.5+cracks)+.026*scatter;
  float inbound = max(0., 1.-(time-launch)/(.18+.04*w));
  float decay = max(0., (time-release)/(.105+.095*grain));
  if (inbound >= 1. || decay >= 1.) {
    gl_Position = vec4(2.,2.,0.,1.);
    gl_PointSize = 1.;
    light = vec3(0.);
    return;
  }
  float p = 4.*a - 3.5*motion + thread*3.;
  float wave = sin(p)+.38*sin(2.45*p+thread*4.);
  float fuzz = (random(seed)+random(seed)+random(seed)-1.5);
  float r = .88+.058*cos(3.*a+motion*2.)+.035*sin(7.*a-motion*3.)
          + .29*thread+.066*wave + fuzz*(.003+.20*pow(w,5.));
  a += .26*motion + .035*sin(p);
  // Resolve a few narrow ridges against the softer, out-of-focus dust.
  float ridge = gl_VertexID > 86000 ? 1. : 0.;
  r += ridge * (.018*sin(16.*a+5.*motion) - fuzz*(.003+.20*pow(w,5.)));
  float z = sin(a)*.33+.18*cos(p);
  // Keep each spark's colour tied to its strand through the entire flight.
  float orbit = a;
  float drift = inbound*inbound;
  float reach = max(3.4, length(viewport)/span*1.6);
  r += drift*(.48+.32*w+.35*fuzz + reach*inbound);
  a -= drift*(1.85+.55*strand+.35*fuzz-.13*sin(9.*a+6.*time));
  // Loosen the filaments into little eddies of ash rather than reversing
  // the arrival. The hot edges linger after the diffuse light has collapsed.
  float ash = decay*decay;
  r += ash*(.16+.26*fuzz+.08*sin(12.*a+decay*5.));
  a += ash*(.21+.22*strand+.33*(w-.5))+.023*decay*sin(74.*u+decay*6.);
  vec2 pos = vec2(r*cos(a)*1.23, r*sin(a)*.78+.11*sin(p+thread*2.));
  pos.y += ash*(.09+.16*w);
  pos = mat2(.94,.342,-.342,.94)*pos;
  if (viewport.y > viewport.x) pos = vec2(pos.y,-pos.x);
  gl_Position = vec4(pos * span / viewport, 0., 1.);

  float caustic = pow(.5+.5*cos(2.*orbit+.87+wave*.4),4.);
  float glint = .25+.75*pow(.5+.5*cos(thread*87.+orbit*3.),3.);
  float glow = .35+.65*caustic;
  vec3 hue = mix(vec3(.27,.48,.77),vec3(.82,.95,1.),.5+.5*sin(3.*orbit+thread*4.));
  hue = mix(hue, vec3(1.,.72,.51), pow(.5+.5*cos(orbit-2.5+thread),5.));
  if (gl_VertexID < 6100) {
    focus = 0.;
    gl_PointSize = max(1., (24.+90.*w)*scale*(1.-.88*smoothstep(.02,.55,inbound))*(1.-smoothstep(.0,.5,decay)));
    light = hue * (.011+.035*glow)*glow;
  } else {
    float bright = pow(grain,28.);
    float speed = smoothstep(.06,.77,inbound);
    float elongation = speed*(.55+2.3*bright);
    vec2 tangent = vec2(-pos.y,pos.x);
    streak = normalize(pos - tangent*.55)*vec2(1.,-1.)*elongation;
    float ember = 1.-smoothstep(.32,.99,decay);
    float spark = bright*decay*(1.-decay);
    gl_PointSize = max(1., max(1.45, (1.45+2.9*bright+.7*z)*scale)*(1.+elongation)*ember);
    light = hue * glow * (.27*glint+(1.75+1.4*speed)*bright+.14*ridge+5.*spark) * min(1.,scale*scale)*ember;
  }
}`;

const fragment = `#version 300 es
precision mediump float;
in vec3 light;
in float focus;
in vec2 streak;
out vec4 color;
void main(){
  vec2 d = gl_PointCoord * 2. - 1.;
  float across = dot(d,vec2(-streak.y,streak.x));
  float r = dot(d,d)+across*across*2.;
  color = vec4(light * mix(exp(-5.*r),exp(-4.*r)+.13*exp(-1.8*r),focus) * (1.-smoothstep(.65,1.,r)),1.);
}`;

function drawVeil(canvas: HTMLCanvasElement, elapsed: number) {
  const start = performance.now() - elapsed;
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'low-power' });
  if (!gl) return;
  const program = gl.createProgram();
  if (!program) return;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) continue;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  // biome-ignore lint/correctness/useHookAtTopLevel: WebGL program binding
  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE);
  const time = gl.getUniformLocation(program, 'time');
  const motion = gl.getUniformLocation(program, 'motion');
  const viewport = gl.getUniformLocation(program, 'viewport');
  const bounds = canvas.parentElement ?? canvas;
  const resize = () => {
    const { clientWidth: width, clientHeight: height } = bounds;
    const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(1800000 / (width * height)));
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(viewport, canvas.width, canvas.height);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(bounds);
  resize();
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    // biome-ignore lint/correctness/useHookAtTopLevel: release the WebGL program
    gl.useProgram(null);
    gl.deleteProgram(program);
    canvas.hidden = true;
  };
  const draw = (now: number) => {
    const ms = Math.max(0, now - start);
    const age = resetParticleTime(ms);
    if (age >= 1 || gl.isContextLost()) return stop();
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(time, age);
    gl.uniform1f(motion, ms / resetSkyDuration);
    gl.drawArrays(gl.POINTS, 0, 108000);
    canvas.hidden = false;
    frame = requestAnimationFrame(draw);
  };
  frame = requestAnimationFrame(draw);
  return stop;
}

export function ResetSky({ elapsed }: { elapsed: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(startResetSky, []);
  useEffect(() => {
    const surface = canvas.current;
    if (!surface || prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low') return;
    if (resetParticleTime(elapsed) >= 1) return;
    return drawVeil(surface, elapsed);
  }, [elapsed]);
  return (
    <div className="reset-sky" aria-hidden="true" style={{ animationDuration: `${minimumResetSkyDuration}ms` }}>
      <canvas ref={canvas} hidden />
    </div>
  );
}
