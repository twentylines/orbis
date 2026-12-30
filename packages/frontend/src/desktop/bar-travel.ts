import { clamp, mix, smooth } from './spring';

/** A lit dot, where it stands now and how bright it is. */
export type LitDot = { x: number; y: number; light: number };
/** The place a dot gets, and which one of the display it is. */
export type DotGoal = { x: number; y: number; cell: number };
type Trip = { from: LitDot; to: DotGoal | undefined; wait: number; lasts: number; at: number };

/** Dots only glide to a place this close. Further away one goes out and another lights up. */
const reach = 20;
const sweep = 0.07;
const byColumn = (one: { x: number; y: number }, other: { x: number; y: number }) => one.x - other.x || one.y - other.y;

/** The nearest pairs first, so that every dot goes the shortest way. */
function nearest(from: LitDot[], to: DotGoal[]) {
  const pairs: { dot: number; goal: number; away: number }[] = [];
  for (const [goal, { x, y }] of to.entries())
    for (const [dot, one] of from.entries()) {
      const away = Math.abs(one.x - x) > reach ? Number.POSITIVE_INFINITY : Math.hypot(one.x - x, one.y - y);
      if (away <= reach) pairs.push({ dot, goal, away });
    }
  pairs.sort((one, other) => one.away - other.away);
  const dots = new Set<number>();
  const starts = new Map<number, LitDot>();
  for (const { dot, goal } of pairs) {
    if (dots.has(dot) || starts.has(goal)) continue;
    dots.add(dot);
    starts.set(goal, from[dot] as LitDot);
  }
  return { starts, left: from.filter((_, dot) => !dots.has(dot)) };
}

/** The dots of one picture on their way to the next one. */
export class DotTravel {
  private trips: Trip[] = [];
  private cells = new Set<number>();

  get busy() {
    return this.trips.length > 0;
  }

  heads(cell: number) {
    return this.cells.has(cell);
  }

  /** `slides` is for the same picture in another place, which moves as a whole. */
  begin(from: LitDot[], to: DotGoal[], slides = false) {
    from.sort(byColumn);
    to.sort(byColumn);
    this.cells = new Set(to.map(({ cell }) => cell));
    if (slides && from.length === to.length) {
      this.trips = from.map((dot, index) => ({ from: dot, to: to[index], wait: 0, lasts: 0.42, at: 0 }));
      return;
    }
    const { starts, left } = nearest(from, to);
    const first = Math.min(from[0]?.x ?? 0, to[0]?.x ?? 0);
    const across = Math.max(1, (from.at(-1)?.x ?? 0) - first, (to.at(-1)?.x ?? 0) - first);
    const wait = (x: number) => (sweep * (x - first)) / across;
    this.trips = [
      ...to.map((goal, index) => ({
        from: starts.get(index) ?? { x: goal.x, y: goal.y, light: 0 },
        to: goal,
        wait: wait(goal.x),
        lasts: 0.34,
        at: 0,
      })),
      ...left.map((dot) => ({ from: dot, to: undefined, wait: wait(dot.x), lasts: 0.2, at: 0 })),
    ];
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

  private place({ from, to, wait, lasts, at }: Trip, brightness: number): LitDot {
    const way = smooth(0, 1, clamp((at - wait) / lasts));
    if (!to) return { ...from, light: from.light * (1 - way) };
    return { x: mix(from.x, to.x, way), y: mix(from.y, to.y, way), light: mix(from.light, brightness, way) };
  }
}
