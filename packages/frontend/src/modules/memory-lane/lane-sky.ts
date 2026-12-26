export type SkyGeometry = { vw: number; vh: number; phone: boolean; P: number; G: number; vpx: number; vpy: number };
type Star = { x: number; y: number; z: number; m: number; size: number; rate: number; tint: boolean };

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * The orbit tunnel behind the moments, on one 2D canvas. Travel moves the stars in depth, the speed of the travel spring draws
 * them as streaks, and orbit rings pass by. It only draws when something changed.
 */
export class LaneSky {
  private ctx: CanvasRenderingContext2D | null;
  private stars: Star[] = [];
  private depth = 1;
  private last = '';
  private ratio = 1;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private geometry: SkyGeometry,
    private tint: string,
  ) {
    this.ctx = canvas.getContext('2d');
    this.resize(geometry);
  }

  resize(geometry: SkyGeometry) {
    this.geometry = geometry;
    this.ratio = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(geometry.vw * this.ratio);
    this.canvas.height = Math.round(geometry.vh * this.ratio);
    this.depth = geometry.P * 6;
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    // Three depths of stars: fine dust that barely moves, a middle field, and a few near stars that pass by quickly.
    const layers = [
      { count: geometry.phone ? 160 : 380, size: [0.45, 0.8], rate: 0.25, light: [0.3, 0.6] },
      { count: geometry.phone ? 110 : 240, size: [0.6, 1.1], rate: 0.7, light: [0.45, 0.9] },
      { count: geometry.phone ? 36 : 70, size: [0.9, 1.5], rate: 1.25, light: [0.6, 1.1] },
    ];
    this.stars = layers.flatMap((layer) =>
      Array.from({ length: layer.count }, () => {
        const angle = random() * Math.PI * 2;
        const radius = (geometry.phone ? 40 : 70) + random() ** 0.75 * (geometry.phone ? 900 : 1700);
        return {
          x: Math.cos(angle) * radius,
          y: Math.sin(angle) * radius,
          z: random() * this.depth,
          m: (layer.light[0] as number) + random() * ((layer.light[1] as number) - (layer.light[0] as number)),
          size: (layer.size[0] as number) + random() * ((layer.size[1] as number) - (layer.size[0] as number)),
          rate: layer.rate,
          tint: random() < 0.16,
        };
      }),
    );
    this.last = '';
  }

  /** `travel` is the lane position, `speed` its velocity, `spread` how far the lane is open, `pointer` -1..1 on both axes. */
  draw(travel: number, speed: number, spread: number, pointer: { x: number; y: number }, still: boolean) {
    const ctx = this.ctx;
    if (!ctx) return;
    const g = this.geometry;
    const v = still ? 0 : speed;
    const key = `${travel.toFixed(4)}|${spread.toFixed(3)}|${v.toFixed(2)}|${pointer.x.toFixed(4)}|${pointer.y.toFixed(4)}`;
    if (key === this.last) return;
    this.last = key;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    const dx = pointer.x * (g.phone ? 8 : 22);
    const dy = pointer.y * (g.phone ? 6 : 14);
    const Z = this.depth;
    const moved = still ? 0 : travel * g.G * 1.25;
    const buckets: [number, number, number, number, number, boolean][][] = [[], [], []];
    for (const star of this.stars) {
      const streak = clamp(v * g.G * 1.25 * 0.05 * star.rate, -g.P * 0.9, g.P * 0.9);
      const z = ((((star.z - moved * star.rate) % Z) + Z) % Z) - g.P * 0.4;
      const near = g.P / (g.P + z);
      if (near > 5) continue;
      const x = g.vpx + (star.x + dx * 1.6) * near;
      const y = g.vpy + (star.y + dy * 1.6) * near;
      if (x < -20 || y < -20 || x > g.vw + 20 || y > g.vh + 20) continue;
      const fade = clamp(1 - (z + g.P * 0.4) / Z, 0, 1);
      const alpha = fade ** 1.5 * star.m * spread;
      if (alpha < 0.04) continue;
      const bucket = alpha > 0.6 ? 2 : alpha > 0.3 ? 1 : 0;
      const tail = g.P / (g.P + Math.max(z + streak, -g.P * 0.6));
      let tx = g.vpx + (star.x + dx * 1.6) * tail - x;
      let ty = g.vpy + (star.y + dy * 1.6) * tail - y;
      const length = Math.hypot(tx, ty);
      const most = (g.phone ? 26 : 44) * star.rate;
      if (length > most) {
        tx *= most / length;
        ty *= most / length;
      }
      buckets[bucket]?.push([x, y, x + tx, y + ty, clamp(star.size * near, 0.45, 2.2), star.tint]);
    }
    const streaking = Math.abs(v * g.G * 1.25 * 0.05) > 2;
    buckets.forEach((stars, bucket) => {
      const alpha = [0.38, 0.66, 0.92][bucket] as number;
      if (streaking) {
        ctx.lineCap = 'round';
        ctx.strokeStyle = `rgb(235 242 240 / ${alpha})`;
        for (const thin of [true, false]) {
          ctx.lineWidth = thin ? 0.7 : 1.4;
          ctx.beginPath();
          for (const [x, y, x0, y0, width] of stars) {
            if (width < 1 !== thin) continue;
            ctx.moveTo(x0, y0);
            ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      } else {
        for (const tinted of [false, true]) {
          ctx.fillStyle = tinted ? `rgb(${this.tint} / ${alpha})` : `rgb(235 242 240 / ${alpha})`;
          ctx.beginPath();
          for (const [x, y, , , width, tint] of stars) {
            if (tint !== tinted) continue;
            if (width < 1.2) ctx.rect(x - width / 2, y - width / 2, width, width);
            else {
              ctx.moveTo(x + width / 2, y);
              ctx.arc(x, y, width / 2, 0, Math.PI * 2);
            }
          }
          ctx.fill();
        }
      }
    });
    const rings = 11;
    const gap = g.G * 0.8;
    const span = rings * gap;
    const radius = g.phone ? 470 : 1020;
    const passed = travel * g.G * 0.9 + (1 - spread) * span * 0.35;
    const front = gap * 1.6;
    for (let ring = 0; ring < rings; ring++) {
      const base = (((ring * gap - passed) % span) + span) % span;
      const z = base - front;
      if (g.P + z < g.P * 0.12) continue;
      const scale = g.P / (g.P + z);
      const r = radius * scale;
      const ox = g.vpx + dx * scale;
      const oy = g.vpy + dy * scale;
      const nearFade = clamp((z + front) / front, 0, 1);
      const farFade = clamp(1 - (z + front) / span, 0, 1) ** 1.7;
      const alpha = 0.34 * nearFade * farFade * spread;
      if (alpha < 0.008) continue;
      ctx.lineWidth = clamp(0.8 * scale, 0.5, 1.8);
      ctx.strokeStyle = `rgb(${this.tint} / ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(ox, oy, r, 0, Math.PI * 2);
      ctx.stroke();
      const which = Math.round((ring * gap - passed - base) / span) * rings + ring;
      const angle = Math.PI * 0.5 + Math.sin(which * 0.9) * 1.05 + which * 0.33;
      ctx.fillStyle = `rgb(${this.tint} / ${Math.min(1, alpha * 2.2).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(ox + Math.cos(angle) * r, oy + Math.sin(angle) * r, clamp(2.2 * scale, 0.8, 4.5), 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
