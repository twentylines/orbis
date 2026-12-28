import { spiralArm } from '@/components/orbis-logo/orbis-logo';
import { clamp, mix, smooth } from '@/desktop/spring';

export type GalaxyView = { width: number; height: number; x: number; y: number; reach: number; phone: boolean };
export type GalaxyFrame = {
  /** Seconds since the flight began. */
  clock: number;
  /** How much of the logo has come together, from loose dust at 0 to the whole mark at 1. */
  formed: number;
  /** The turn of the whole galaxy. */
  turn: number;
  /** 0 while the dust gathers, 1 once a window came out of the finished logo. */
  open: number;
  /** The short light when the logo is whole. */
  flash: number;
  light: number;
};
type Grain = { radius: number; angle: number; far: number; wind: number; order: number; size: number; light: number; pace: number; glow: number };
type Star = { angle: number; radius: number; depth: number; light: number };

const CORE = 32;
const EDGE = 27;
const SOFT = 0.17;
const DEPTH = 3;

function armPoints() {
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
  return points;
}

/** Dust and stars that run back in time and come together as the Orbis logo. */
export class TimeGalaxy {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly arm = new Path2D(spiralArm);
  private readonly length: number;
  private readonly grains: Grain[];
  private readonly mist: Pick<Grain, 'order' | 'radius' | 'angle'>[];
  private readonly stars: Star[];
  private readonly glows: HTMLCanvasElement[];
  private ratio = 1;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private view: GalaxyView,
    private readonly tint: string,
  ) {
    this.ctx = canvas.getContext('2d');
    let seed = 29;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const spine = armPoints();
    this.length = spine.at(-1)?.at ?? 1;
    const each = view.phone ? 760 : 1400;
    this.grains = Array.from({ length: each * 3 }, (_, index) => {
      const order = (Math.floor(index / 3) + random()) / each;
      const next = Math.max(
        1,
        spine.findIndex((point) => point.at >= order * this.length),
      );
      const [from, to] = [spine[next - 1], spine[next]] as [(typeof spine)[0], (typeof spine)[0]];
      const part = clamp((order * this.length - from.at) / (to.at - from.at || 1));
      const heading = Math.atan2(to.y - from.y, to.x - from.x);
      const side = (random() + random() + random() - 1.5) * 1.62;
      const x = mix(from.x, to.x, part) - Math.sin(heading) * side - CORE;
      const y = mix(from.y, to.y, part) + Math.cos(heading) * side - CORE;
      const bright = random();
      return {
        radius: Math.hypot(x, y) / EDGE,
        angle: Math.atan2(y, x) + ((index % 3) / 3) * Math.PI * 2,
        far: 0.34 + order * 1.75 + random() ** 3 * 1.3,
        wind: 1.1 + order * 1.5 + (random() + random() - 1) * 0.55,
        order,
        size: 0.42 + bright ** 9 * 1.7,
        light: 0.22 + 0.78 * random() ** 1.6,
        pace: 0.05 + random() * 0.02,
        glow: bright > 0.9 || random() > 0.35 + order * 0.65 ? 0 : random() < 0.5 ? 1 : 2,
      };
    });
    // One picture after the other draws faster than all of them mixed.
    this.grains.sort((one, other) => one.glow - other.glow);
    this.mist = Array.from({ length: 64 * 3 }, (_, index) => {
      const order = Math.floor(index / 3) / 63;
      const point = spine.find((one) => one.at >= order * this.length) ?? (spine.at(-1) as (typeof spine)[0]);
      return {
        order,
        radius: Math.hypot(point.x - CORE, point.y - CORE) / EDGE,
        angle: Math.atan2(point.y - CORE, point.x - CORE) + ((index % 3) / 3) * Math.PI * 2,
      };
    });
    this.stars = Array.from({ length: view.phone ? 170 : 340 }, () => ({
      angle: random() * Math.PI * 2,
      radius: 0.12 + random() ** 0.6,
      depth: random() * DEPTH,
      light: 0.25 + 0.75 * random() ** 2,
    }));
    this.glows = ['236 246 242', tint, tint].map((colour, index) => {
      const glow = document.createElement('canvas');
      glow.width = glow.height = 32;
      const paint = glow.getContext('2d');
      const shade = paint?.createRadialGradient(16, 16, 0, 16, 16, 16);
      if (!paint || !shade) return glow;
      shade.addColorStop(0, `rgb(255 255 255 / ${index === 2 ? 0.75 : 1})`);
      shade.addColorStop(0.22, `rgb(${colour} / 0.8)`);
      shade.addColorStop(0.5, `rgb(${colour} / 0.16)`);
      shade.addColorStop(1, `rgb(${colour} / 0)`);
      paint.fillStyle = shade;
      paint.fillRect(0, 0, 32, 32);
      return glow;
    });
    this.resize(view);
  }

  resize(view: GalaxyView) {
    this.view = view;
    this.ratio = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(view.width * this.ratio);
    this.canvas.height = Math.round(view.height * this.ratio);
  }

  draw(frame: GalaxyFrame) {
    const ctx = this.ctx;
    const ratio = this.ratio;
    const { width, height } = this.view;
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (frame.light <= 0.004) return;
    ctx.globalCompositeOperation = 'lighter';
    this.drawStars(ctx, frame);
    this.drawHaze(ctx, frame);
    this.drawArms(ctx, frame);
    this.drawGrains(ctx, frame);
    this.drawCore(ctx, frame);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  /** They fall towards the middle, as time runs back. */
  private drawStars(ctx: CanvasRenderingContext2D, { clock, light, open, formed }: GalaxyFrame) {
    const { width, height, x, y } = this.view;
    const span = Math.hypot(width, height) * 0.62;
    const speed = 0.2 + 0.1 * formed;
    ctx.lineCap = 'round';
    for (const star of this.stars) {
      const depth = (star.depth + clock * speed) % DEPTH;
      const near = 1 / (0.3 + depth);
      const tail = 1 / (0.3 + Math.max(0, depth - 0.045 * speed * 5));
      const [dx, dy] = [Math.cos(star.angle) * star.radius * span, Math.sin(star.angle) * star.radius * span];
      const [px, py] = [x + dx * near, y + dy * near];
      if (px < -40 || py < -40 || px > width + 40 || py > height + 40) continue;
      const alpha = star.light * light * smooth(0, 0.35, depth) * (1 - smooth(DEPTH * 0.62, DEPTH, depth)) * (1 - open * 0.4) * 0.8;
      if (alpha < 0.03) continue;
      ctx.strokeStyle = `rgb(226 238 233 / ${alpha.toFixed(2)})`;
      ctx.lineWidth = clamp(near * 0.85, 0.6, 1.7);
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(x + dx * tail + 0.4, y + dy * tail);
      ctx.stroke();
    }
  }

  private drawHaze(ctx: CanvasRenderingContext2D, { formed, light, open, flash }: GalaxyFrame) {
    const { x, y, reach } = this.view;
    const radius = reach * (1.9 - 0.35 * formed + flash * 0.5);
    const shade = ctx.createRadialGradient(x, y, 0, x, y, radius);
    const power = light * (1 - open) * (0.2 + 0.1 * formed + 0.24 * flash);
    shade.addColorStop(0, `rgb(${this.tint} / ${power.toFixed(3)})`);
    shade.addColorStop(0.35, `rgb(${this.tint} / ${(power * 0.42).toFixed(3)})`);
    shade.addColorStop(1, `rgb(${this.tint} / 0)`);
    ctx.fillStyle = shade;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  /** The clean mark appears once all of its dust is there. */
  private drawArms(ctx: CanvasRenderingContext2D, { formed, turn, light, open, flash }: GalaxyFrame) {
    const { x, y, reach } = this.view;
    const swell = 1 + open * 1.5;
    const mist = this.glows[1] as HTMLCanvasElement;
    const size = reach * (0.42 + flash * 0.25) * swell;
    for (const { order, radius, angle } of this.mist) {
      const alpha = light * smooth(0, SOFT, formed * (1 + SOFT) - order) * (1 - smooth(0, 0.7, open)) * (0.075 + flash * 0.05) * (1 - order * 0.45);
      if (alpha < 0.004) continue;
      ctx.globalAlpha = alpha;
      ctx.drawImage(
        mist,
        x + Math.cos(angle + turn) * radius * reach * swell - size / 2,
        y + Math.sin(angle + turn) * radius * reach * swell - size / 2,
        size,
        size,
      );
    }
    const whole = light * (1 - smooth(0, 0.7, open)) * smooth(0.965, 1, formed);
    if (whole < 0.01) return;
    const scale = (reach / EDGE) * swell;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(turn);
    ctx.scale(scale, scale);
    ctx.lineCap = 'round';
    ctx.lineWidth = 3.6;
    const shade = ctx.createRadialGradient(CORE, CORE, 0, CORE, CORE, 28);
    shade.addColorStop(0, 'rgb(244 250 247)');
    shade.addColorStop(0.35, 'rgb(236 245 241)');
    shade.addColorStop(1, `rgb(${this.tint})`);
    ctx.strokeStyle = shade;
    ctx.globalAlpha = whole;
    for (let arm = 0; arm < 3; arm++) {
      ctx.save();
      ctx.rotate((arm / 3) * Math.PI * 2);
      ctx.translate(-CORE, -CORE);
      ctx.stroke(this.arm);
      ctx.restore();
    }
    ctx.restore();
  }

  private drawGrains(ctx: CanvasRenderingContext2D, { clock, formed, turn, light, open, flash }: GalaxyFrame) {
    const { x, y, reach, phone } = this.view;
    const burst = 1 + open * 2.6;
    const grow = phone ? 0.85 : 1;
    for (const grain of this.grains) {
      const home = smooth(0, SOFT, formed * (1 + SOFT) - grain.order);
      const loose = 1 - home;
      const radius = mix(grain.radius, grain.far, loose ** 0.8) * reach * burst;
      const angle = grain.angle + turn - loose * grain.wind - clock * grain.pace * loose;
      const flat = 1 - 0.24 * loose;
      const alpha = grain.light * light * (1 - smooth(0.1, 0.95, open)) * mix(0.5, 1, home) * (1 - smooth(2.1, 3.1, radius / reach / burst) * 0.6);
      if (alpha < 0.03) continue;
      // A grain shines while it falls into place.
      const caught = home > 0 && home < 1 ? Math.sin(home * Math.PI) : 0;
      const size = (grain.size * mix(5, 6.4, home) + caught * 2.6 + flash * 0.6) * grow;
      ctx.globalAlpha = clamp(alpha + caught * 0.3);
      ctx.drawImage(
        this.glows[grain.glow] as HTMLCanvasElement,
        x + Math.cos(angle) * radius - size / 2,
        y + Math.sin(angle) * radius * flat - size / 2,
        size,
        size,
      );
    }
  }

  private drawCore(ctx: CanvasRenderingContext2D, { light, open, flash, formed }: GalaxyFrame) {
    const { x, y, reach } = this.view;
    const alpha = light * (1 - smooth(0, 0.5, open));
    if (alpha < 0.01) return;
    const size = reach * (0.44 + 0.34 * formed + flash * 0.3);
    ctx.globalAlpha = alpha * 0.7;
    ctx.drawImage(this.glows[1] as HTMLCanvasElement, x - size / 2, y - size / 2, size, size);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = 'rgb(250 253 252)';
    ctx.beginPath();
    ctx.arc(x, y, (reach / EDGE) * mix(0.7, 3.2, smooth(0, 1, formed) ** 1.4) * (1 + flash * 0.25), 0, Math.PI * 2);
    ctx.fill();
    if (flash <= 0.01) return;
    ctx.globalAlpha = clamp(flash * light * 0.5);
    ctx.strokeStyle = `rgb(${this.tint})`;
    ctx.lineWidth = 1.5 + flash * 3;
    ctx.beginPath();
    ctx.arc(x, y, reach * (1 + (1 - flash) * 1.7), 0, Math.PI * 2);
    ctx.stroke();
  }
}
