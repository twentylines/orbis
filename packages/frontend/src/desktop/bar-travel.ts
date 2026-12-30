import { clamp, mix, smooth } from './spring';

/** A lit dot, where it stands now and how bright it is. */
export type LitDot = { x: number; y: number; light: number };
/** The place a dot gets, and which one of the display it is. */
export type DotGoal = { x: number; y: number; cell: number };
type Trip = { from: LitDot; to: DotGoal | undefined; wait: number; lasts: number; bow: number; at: number };

const sweep = 0.2;
const byColumn = (one: { x: number; y: number }, other: { x: number; y: number }) => one.x - other.x || one.y - other.y;
const chance = (seed: number) => ((seed * 7919) % 101) / 101;

/** The dots of one picture on their way to the next one. Where there are too few they split up, where there are too many they meet. */
export class DotTravel {
  private trips: Trip[] = [];
  private cells = new Set<number>();

  get busy() {
    return this.trips.length > 0;
  }

  heads(cell: number) {
    return this.cells.has(cell);
  }

  begin(from: LitDot[], to: DotGoal[]) {
    from.sort(byColumn);
    to.sort(byColumn);
    const count = Math.max(from.length, to.length);
    const first = Math.min(from[0]?.x ?? 0, to[0]?.x ?? 0);
    const across = Math.max(1, (from.at(-1)?.x ?? 0) - first, (to.at(-1)?.x ?? 0) - first);
    this.cells = new Set(to.map(({ cell }) => cell));
    this.trips = Array.from({ length: from.length ? count : 0 }, (_, index) => {
      const start = from[Math.floor((index * from.length) / count)] as LitDot;
      const end = to[Math.floor((index * to.length) / count)];
      const away = end ? Math.hypot(end.x - start.x, end.y - start.y) : 0;
      return {
        from: start,
        to: end,
        wait: end ? sweep * ((start.x - first) / across) + 0.05 * chance(index + 3) : 0,
        lasts: end ? 0.34 + 0.12 * chance(index + 11) + Math.min(0.2, away / 1400) : 0.16,
        bow: (chance(index + 29) - 0.5) * Math.min(26, away * 0.5),
        at: 0,
      };
    });
  }

  clear() {
    this.trips = [];
    this.cells.clear();
  }

  /** Where the dots are that have not arrived yet. */
  now(): LitDot[] {
    return this.trips.map((trip) => this.place(trip, 1));
  }

  step(seconds: number, arrives: (cell: number) => void) {
    this.trips = this.trips.filter((trip) => {
      trip.at += seconds;
      if (trip.at < trip.wait + trip.lasts) return true;
      const cell = trip.to?.cell;
      if (cell !== undefined && this.cells.delete(cell)) arrives(cell);
      return false;
    });
  }

  draw(paint: CanvasRenderingContext2D, left: number, right: number, lightOf: (cell: number) => number) {
    for (const trip of this.trips) {
      const { x, y, light } = this.place(trip, trip.to ? lightOf(trip.to.cell) : 0);
      const seen = clamp(Math.min(x - left, right - x) / 8);
      if (!seen || light <= 0) continue;
      paint.globalAlpha = Math.min(1, 0.17 + 0.83 * light) * seen;
      paint.beginPath();
      paint.arc(x, y, 1.05 + 1.2 * light, 0, Math.PI * 2);
      paint.fill();
    }
  }

  private place({ from, to, wait, lasts, bow, at }: Trip, brightness: number): LitDot {
    const gone = clamp((at - wait) / lasts);
    if (!to) return { ...from, light: from.light * (1 - gone) };
    const way = smooth(0, 1, gone);
    const swing = Math.sin(gone * Math.PI);
    const across = Math.max(1, Math.hypot(to.x - from.x, to.y - from.y));
    return {
      x: mix(from.x, to.x, way) - ((to.y - from.y) / across) * bow * swing,
      y: mix(from.y, to.y, way) + ((to.x - from.x) / across) * bow * swing,
      light: mix(from.light, brightness, way) * (1 - 0.3 * swing),
    };
  }
}
