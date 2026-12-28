import { clamp } from '@/desktop/spring';

type Star = { x: number; y: number; z: number; size: number; light: number; tint: boolean };
export type TunnelView = { width: number; height: number; phone: boolean };
export type TunnelFrame = {
  /** How far the flight has gone since it began, and how fast it goes. Both turn negative on the way forward in time. */
  shift: number;
  speed: number;
  x: number;
  y: number;
  light: number;
};

export const LENS = 900;
const DEPTH = 5400;
const RINGS = 9;
const GAP = DEPTH / RINGS;
const wrap = (value: number, span: number) => ((value % span) + span) % span;

/** The Orbis galaxy, flown through: stars, orbits with their planets, and the three arms around them. */
export class TimeTunnel {
  private ctx: CanvasRenderingContext2D | null = null;
  private stars: Star[] = [];
  private arms: [number, number, number, number][] = [];
  private ratio = 1;
  private view: TunnelView = { width: 0, height: 0, phone: false };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    view: TunnelView,
    private readonly tint: string,
  ) {
    this.ctx = canvas.getContext('2d');
    this.resize(view);
  }

  resize(view: TunnelView) {
    this.view = view;
    this.ratio = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(view.width * this.ratio);
    this.canvas.height = Math.round(view.height * this.ratio);
    let seed = 11;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    this.stars = Array.from({ length: view.phone ? 220 : 480 }, () => {
      const angle = random() * Math.PI * 2;
      const radius = 90 + random() ** 0.7 * (view.phone ? 1100 : 2100);
      return {
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
        z: random() * DEPTH,
        size: 0.5 + random() * 0.9,
        light: 0.45 + random() * 0.65,
        tint: random() < 0.3,
      };
    });
    const each = view.phone ? 150 : 270;
    const width = view.phone ? 250 : 430;
    this.arms = Array.from({ length: each * 3 }, (_, index) => {
      const depth = ((Math.floor(index / 3) + random() * 0.8) / each) * DEPTH;
      const angle = ((index % 3) / 3 + depth / DEPTH) * Math.PI * 2 + (random() - 0.5) * 0.13;
      return [angle, width * (0.93 + random() * 0.14), depth, 0.5 + random() * 0.6];
    });
  }

  draw({ shift, speed, x: cx, y: cy, light }: TunnelFrame) {
    const ctx = this.ctx;
    if (!ctx) return;
    const { width, height } = this.view;
    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (light <= 0.004) return;
    ctx.lineCap = 'round';
    this.drawStars(ctx, shift, speed, cx, cy, light);
    this.drawOrbits(ctx, shift, cx, cy, light);
    this.drawArms(ctx, shift, speed, cx, cy, light);
  }

  private drawStars(ctx: CanvasRenderingContext2D, shift: number, speed: number, cx: number, cy: number, light: number) {
    const { width, height } = this.view;
    const reach = speed * 0.085;
    const buckets = new Map<number, number[]>();
    for (const star of this.stars) {
      const z = wrap(star.z - shift, DEPTH) - LENS * 0.55;
      const near = LENS / (LENS + z);
      const x = cx + star.x * near;
      const y = cy + star.y * near;
      const tail = LENS / (LENS + Math.max(z + reach, -LENS * 0.7));
      let dx = star.x * (tail - near);
      let dy = star.y * (tail - near);
      const length = Math.hypot(dx, dy);
      if (length > 340) {
        dx *= 340 / length;
        dy *= 340 / length;
      }
      if (Math.max(x, x + dx) < 0 || Math.max(y, y + dy) < 0 || Math.min(x, x + dx) > width || Math.min(y, y + dy) > height) continue;
      const fade = clamp(1 - (z + LENS * 0.55) / DEPTH) ** 1.3 * star.light * light;
      if (fade < 0.05) continue;
      const step = Math.min(4, Math.ceil(fade * 4));
      const wide = star.size * near > 1.3;
      const key = step * 4 + (wide ? 2 : 0) + (star.tint ? 1 : 0);
      const lines = buckets.get(key) ?? [];
      if (!lines.length) buckets.set(key, lines);
      lines.push(x, y, length < 0.6 ? x + 0.6 : x + dx, y + dy);
    }
    for (const [key, lines] of buckets) {
      const alpha = (Math.floor(key / 4) / 4) * 0.92;
      ctx.strokeStyle = key & 1 ? `rgb(${this.tint} / ${alpha})` : `rgb(240 246 244 / ${alpha})`;
      ctx.lineWidth = key & 2 ? 1.9 : 1;
      this.strokes(ctx, lines);
    }
  }

  /** The three arms of the Orbis galaxy, seen from inside. Their turn repeats with the depth, so they never end. */
  private drawArms(ctx: CanvasRenderingContext2D, shift: number, speed: number, cx: number, cy: number, light: number) {
    const buckets = new Map<number, number[]>();
    for (const [angle, radius, depth, light0] of this.arms) {
      const z = wrap(depth - shift, DEPTH) - LENS * 0.6;
      const near = LENS / (LENS + z);
      const alpha = clamp(1 - (z + LENS * 0.6) / DEPTH) ** 0.8 * light0 * light;
      if (alpha < 0.05) continue;
      const tail = LENS / (LENS + Math.max(z + speed * 0.016, -LENS * 0.7));
      const x = Math.cos(angle) * radius;
      const y = Math.sin(angle) * radius;
      const key = Math.min(4, Math.ceil(alpha * 4)) * 8 + Math.min(7, Math.ceil(near * 1.7));
      const lines = buckets.get(key) ?? [];
      if (!lines.length) buckets.set(key, lines);
      lines.push(cx + x * near, cy + y * near, cx + x * tail + 0.3, cy + y * tail);
    }
    for (const [key, lines] of buckets) {
      ctx.strokeStyle = `rgb(${this.tint} / ${(Math.floor(key / 8) / 4) * 0.95})`;
      ctx.lineWidth = 0.9 + (key % 8) * 1.05;
      this.strokes(ctx, lines);
    }
  }

  private drawOrbits(ctx: CanvasRenderingContext2D, shift: number, cx: number, cy: number, light: number) {
    const world = this.view.phone ? 430 : 820;
    for (let ring = 0; ring < RINGS; ring++) {
      const travel = wrap(ring * GAP - shift, DEPTH);
      const near = LENS / (LENS + travel - LENS * 0.6);
      const alpha = 0.55 * light * clamp(1 - travel / DEPTH) ** 1.4 * clamp(travel / (LENS * 0.35));
      if (alpha < 0.01) continue;
      const lap = Math.floor((ring * GAP - shift) / DEPTH);
      const planet = -shift * 0.001 + (lap * RINGS + ring) * 1.7;
      const radius = world * near;
      ctx.lineWidth = clamp(near * 1.2, 0.7, 2.4);
      ctx.strokeStyle = `rgb(${this.tint} / ${(alpha * 0.6).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = `rgb(${this.tint} / ${Math.min(1, alpha * 2).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(planet) * radius, cy + Math.sin(planet) * radius, clamp(6 * near, 1.2, 14), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private strokes(ctx: CanvasRenderingContext2D, lines: number[]) {
    ctx.beginPath();
    for (let at = 0; at < lines.length; at += 4) {
      ctx.moveTo(lines[at] as number, lines[at + 1] as number);
      ctx.lineTo(lines[at + 2] as number, lines[at + 3] as number);
    }
    ctx.stroke();
  }
}
