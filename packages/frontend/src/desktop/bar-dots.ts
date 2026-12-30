import type { Sky } from '@runtipi/common/schemas/weather';
import { dotSigns, dotText, dotWeather, endsWithDots } from './bar-glyphs';
import { type DotGoal, DotTravel, type LitDot } from './bar-travel';
import { fallsHere, moves } from './bar-weather';
import { prefersReducedMotion } from './motion-setting';
import { clamp, frameSeconds, mix, Spring } from './spring';

export type DotPicture = {
  /** The first one that has room is shown. */
  texts?: string[];
  sign?: keyof typeof dotSigns;
  weather?: { sky: Sky; day: boolean; text: string };
  /** How far the display is filled from the left, 0 to 1. */
  fill?: number;
  /** Work without a known end passes through the dots. */
  flows?: boolean;
  /** How much of the sign is lit, clockwise from the top. */
  part?: number;
  /** Lights up from its left side instead of its middle. */
  drawn?: boolean;
  /** Stands in the middle of the free dots instead of the middle of the bar. */
  free?: boolean;
};

const pitch = 6;
const rows = 7;
const half = pitch * 7;
const stiffness = 420;
const damping = 24;
const filled = 0.44;
const turn = Math.PI * 2;
const flightTime = 0.78;
const beside = 10;

/** How much room a text needs. */
export const roomFor = (text: string) => (dotText(text)?.[0]?.length ?? 0) * pitch + beside * 2;

/** A row of dots over the whole bar. It is only seen where nothing else of the bar stands. */
export class DotDisplay {
  private columns = 0;
  private start = 0;
  private width = 0;
  private height = 0;
  private density = 0;
  private value = new Float32Array(0);
  private speed = new Float32Array(0);
  private target = new Float32Array(0);
  private wait = new Float32Array(0);
  /** The letter of each dot of the weather that moves by itself. */
  private alive = new Uint8Array(0);
  /** How much of the weather is seen around its sign, and which one. */
  private air = 0;
  private sky: { sky: Sky; day: boolean; from: number; to: number } | undefined;
  private clock = 0;
  private left = 0;
  private right = 0;
  private aim = { left: 0, right: 0 };
  private picture: DotPicture = {};
  private shown = '';
  private frame = 0;
  private last = 0;
  private flow = 0;
  private flight: { from: number; began: number } | undefined;
  private ink = '#f5f8f2';
  private filledTo: number | undefined;
  private readonly travel = new DotTravel();
  /** The text that stands there, and its first column. */
  private written: { rows: readonly string[]; first: number } | undefined;
  /** New columns push the others aside, as many to the left and to the right as needed. */
  private parting: { first: number; count: number; left: number; right: number; at: Spring } | undefined;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly given?: string,
  ) {}

  resize(width: number, height: number) {
    const density = Math.max(2, window.devicePixelRatio || 1);
    if (width === this.width && height === this.height && density === this.density) return;
    this.width = width;
    this.height = height;
    this.density = density;
    this.canvas.width = Math.round(width * density);
    this.canvas.height = Math.round(height * density);
    this.columns = Math.max(0, Math.floor((width - 12) / pitch));
    this.start = (width - pitch * (this.columns - 1)) / 2;
    const count = this.columns * rows;
    [this.value, this.speed, this.target, this.wait] = [0, 0, 0, 0].map(() => new Float32Array(count)) as [
      Float32Array<ArrayBuffer>,
      Float32Array<ArrayBuffer>,
      Float32Array<ArrayBuffer>,
      Float32Array<ArrayBuffer>,
    ];
    this.alive = new Uint8Array(count);
    this.parting = undefined;
    this.written = undefined;
    this.travel.clear();
    this.shown = '';
    this.show(this.picture, true);
  }

  /** Where the dots are seen now, and where that ends once the bar stands still. */
  bounds(left: number, right: number, aim = { left, right }) {
    const moved = Math.abs(left - this.left) > 0.05 || Math.abs(right - this.right) > 0.05;
    this.left = left;
    this.right = right;
    if (aim.left !== this.aim.left || aim.right !== this.aim.right) {
      this.aim = aim;
      this.show(this.picture);
    }
    if (moved && !this.frame) this.draw();
  }

  show(picture: DotPicture, now = prefersReducedMotion()) {
    this.picture = picture;
    this.ink = this.given || getComputedStyle(this.canvas).color || this.ink;
    const room = this.aim.right - this.aim.left;
    const drawn = picture.sign
      ? dotSigns[picture.sign]
      : [picture.weather && dotWeather(picture.weather.sky, picture.weather.day, picture.weather.text), ...(picture.texts?.map(dotText) ?? [])].find(
          (text) => text && (text[0]?.length ?? 0) * pitch <= room - beside * 2,
        );
    const across = drawn?.[0]?.length ?? 0;
    // The time stays in the middle of the bar, whatever stands beside it, for as long as there is room.
    const middle = picture.free ? ((this.aim.left + this.aim.right) / 2 - this.start) / pitch : (this.columns - 1) / 2;
    const lowest = Math.ceil((this.aim.left + beside - this.start) / pitch);
    const highest = Math.floor((this.aim.right - beside - this.start) / pitch) - across + 1;
    const first = Math.min(Math.max(Math.round(middle - (across - 1) / 2), lowest), Math.max(lowest, highest));
    const { fill = 0, part = 1 } = picture;
    const key = [drawn?.join(''), first, fill.toFixed(3), part.toFixed(3), picture.flows].join();
    if (key === this.shown && !now) return;
    const same = this.shown.split(',')[0]?.length === drawn?.join('').length && (part < 1 || fill > 0);
    const before = this.shown.split(',', 2);
    this.shown = key;
    this.part(drawn && !picture.sign && !picture.weather && !fill ? { rows: drawn, first } : undefined, now);
    const { parting } = this;
    const closes = parting?.at.target === 0 ? parting : undefined;
    if (picture.weather) this.sky = { ...picture.weather, from: first - 2, to: first + across + 2 };
    const end = mix(this.aim.left, this.aim.right, fill);
    // How far a task is moves on dot by dot.
    const reached = this.filledTo ?? this.aim.left;
    this.filledTo = fill > 0 ? end : undefined;
    const goesOn = (column: number) => 0.45 * clamp((this.start + column * pitch - reached) / Math.max(1, Math.abs(end - reached)));
    const lit = now || same || parting || !across ? [] : this.litDots();
    // Where a letter only changes, what stays the same stands still.
    const stays = before[0]?.length === drawn?.join('').length && before[1] === String(first);
    const goals: DotGoal[] = [];
    if (!same) this.stopTravel(across > 0 && !parting);
    for (let row = 0; row < rows; row++)
      for (let column = 0; column < this.columns; column++) {
        const at = row * this.columns + column;
        const inside = closes ? column - closes.first - closes.count : column - first;
        let kind = '.';
        let light = fill > 0 && this.start + column * pitch < end ? filled : 0;
        if (across && inside >= -2 && inside < across + 2) {
          light = 0;
          kind = drawn?.[row]?.[inside] ?? '.';
          if (kind !== '.') light = part < 1 && this.angle(inside, row, across) > part ? 0.3 : 1;
        }
        if (lit.length && kind !== '.' && !(stays && (this.value[at] ?? 0) > 0.6)) {
          goals.push({ x: this.start + column * pitch, y: this.height / 2 + (row - 3) * pitch, cell: at });
          this.value[at] = 0;
          this.speed[at] = 0;
        }
        // A dot that goes dark keeps moving the way it did.
        if (light) this.alive[at] = picture.weather && kind !== '#' ? kind.charCodeAt(0) : 0;
        if (this.target[at] === light || this.travel.heads(at)) {
          this.target[at] = light;
          continue;
        }
        this.target[at] = light;
        const away = picture.drawn ? inside * 0.028 : Math.abs(inside - across / 2) * 0.007;
        const fresh = parting && !closes ? Math.max(0, parting.first + parting.count - column) * 0.0028 : Math.max(0, away);
        this.wait[at] = now || !light ? 0 : light === filled ? goesOn(column) : same ? 0 : fresh + Math.abs(row - 3) * 0.008;
      }
    if (goals.length) this.travelTo(lit, goals, before[0] === drawn?.join('') && before[1] !== String(first));
    if (now) {
      this.value.set(this.target);
      this.speed.fill(0);
      this.wait.fill(0);
    }
    this.draw();
    this.wake();
  }

  private place(at: number) {
    return { x: this.start + (at % this.columns) * pitch, y: this.height / 2 + (Math.floor(at / this.columns) - 3) * pitch };
  }

  private lightOf(at: number) {
    const kind = this.alive[at];
    const light = this.target[at] ?? 0;
    return kind ? light * moves(kind, at % this.columns, Math.floor(at / this.columns), this.clock) : light;
  }

  private litDots(): (LitDot & { cell?: number })[] {
    const standing: (LitDot & { cell?: number })[] = [];
    for (let at = 0; at < this.value.length; at++) {
      const light = clamp(this.value[at] ?? 0);
      if (light > 0.6) standing.push({ ...this.place(at), light, cell: at });
    }
    return [...standing, ...this.travel.now()];
  }

  /** What was on its way is asked again where it goes. Without a new place it goes out where it is. */
  private stopTravel(goesOn: boolean) {
    if (!this.travel.busy) return;
    for (let at = 0; at < this.target.length; at++)
      if (this.travel.heads(at)) {
        this.target[at] = 0;
        this.wait[at] = 0;
      }
    const left = this.travel.now();
    this.travel.clear();
    if (!goesOn) this.travel.begin(left, []);
  }

  private travelTo(lit: (LitDot & { cell?: number })[], goals: DotGoal[], slides: boolean) {
    const going = new Set(goals.map(({ cell }) => cell));
    const from = lit.filter(({ cell }) => cell === undefined || going.has(cell) || !this.target[cell]);
    for (const { cell } of from)
      if (cell !== undefined) {
        this.value[cell] = 0;
        this.speed[cell] = 0;
      }
    if (!from.length) return;
    for (const { cell } of goals) this.wait[cell] = Number.POSITIVE_INFINITY;
    this.travel.begin(from, goals, slides);
  }

  /** Lets a longer text open in front of the one it ends with, or close again. */
  private part(next: { rows: readonly string[]; first: number } | undefined, now: boolean) {
    const before = this.written;
    this.written = next;
    const { parting } = this;
    // What closes while the letters go dark still closes.
    if (!next && !now && parting?.at.target === 0) return;
    if (parting) {
      const opens = next && next.rows[0]?.length !== before?.rows[0]?.length && next.first === parting.first && parting.at.target === 0;
      if (opens && !now) {
        parting.at.target = 1;
        return;
      }
      if (parting.at.target === 0) this.shift(parting, false);
      this.parting = undefined;
    }
    if (!next || !before || now) return;
    const [long, short] = (next.rows[0]?.length ?? 0) > (before.rows[0]?.length ?? 0) ? [next, before] : [before, next];
    if (!endsWithDots(long.rows, short.rows)) return;
    const count = (long.rows[0]?.length ?? 0) - (short.rows[0]?.length ?? 0);
    const right = long.first + count - short.first;
    const at = new Spring(long === next ? 0 : 1, 230, 23);
    at.target = long === next ? 1 : 0;
    this.parting = { first: long.first, count, left: count - right, right, at };
    if (long === next) this.shift(this.parting, true);
  }

  /** Moves every dot to the column it has with the new ones, or without them. */
  private shift({ first, count, left, right }: { first: number; count: number; left: number; right: number }, opens: boolean) {
    const { columns } = this;
    const from = (column: number) => {
      if (!opens) return column < first + left ? column - left : column + right;
      if (column < first) return column + left;
      return column < first + count ? -1 : column - right;
    };
    for (const dots of [this.value, this.speed, this.target, this.wait, this.alive]) {
      const old = dots.slice();
      for (let row = 0; row < rows; row++)
        for (let column = 0; column < columns; column++) {
          const source = from(column);
          dots[row * columns + column] = source < 0 || source >= columns ? 0 : (old[row * columns + source] ?? 0);
        }
    }
  }

  /** The dots of the setup ended in the mark. From there they run on into the bar. */
  arrive(from: number) {
    if (prefersReducedMotion() || !this.columns) return;
    this.flight = { from, began: performance.now() };
    this.travel.clear();
    this.wait.fill(0);
    this.value.set(this.target);
    this.wake();
  }

  /** Lets the picture come up again, as when the bar appears. */
  replay() {
    if (prefersReducedMotion()) return;
    this.value.fill(0);
    this.speed.fill(0);
    this.target.fill(0);
    this.travel.clear();
    this.wait.fill(0);
    this.shown = '';
    this.show(this.picture);
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private angle(column: number, row: number, across: number) {
    const angle = Math.atan2(column - (across - 1) / 2, 3 - row) / turn;
    return angle < 0 ? angle + 1 : angle;
  }

  private wake() {
    if (this.frame) return;
    this.last = performance.now();
    const tick = (now: number) => {
      const seconds = frameSeconds(now, this.last);
      this.last = now;
      const busy = this.step(seconds);
      this.draw(now);
      this.frame = busy ? requestAnimationFrame(tick) : 0;
    };
    this.frame = requestAnimationFrame(tick);
  }

  private step(seconds: number) {
    const { value, speed, target, wait } = this;
    const flows = Boolean(this.picture.flows) && !prefersReducedMotion();
    const airy = this.picture.weather ? 1 : 0;
    this.air += Math.max(-seconds / 0.5, Math.min(seconds / 0.9, airy - this.air));
    this.clock += seconds;
    let busy = flows || this.flight !== undefined || (!prefersReducedMotion() && (airy > 0 || this.air > 0.001));
    if (flows) this.flow = (this.flow + seconds / 2.6) % 1;
    if (this.travel.busy) {
      busy = true;
      this.travel.step(seconds, (cell) => {
        this.wait[cell] = 0;
        this.value[cell] = this.target[cell] ?? 0;
        this.speed[cell] = 0;
      });
    }
    const { parting } = this;
    if (parting) {
      const goesOn = parting.at.step(seconds, prefersReducedMotion());
      if (!goesOn || (parting.at.target === 0 && parting.at.value <= 0.002)) {
        if (parting.at.target === 0) this.shift(parting, false);
        this.parting = undefined;
      }
      busy = true;
    }
    const slices = Math.max(1, Math.ceil(seconds / 0.006));
    const slice = seconds / slices;
    for (let at = 0; at < value.length; at++) {
      if ((wait[at] ?? 0) > 0) {
        wait[at] = (wait[at] ?? 0) - seconds;
        busy = true;
        continue;
      }
      let now = value[at] ?? 0;
      let moves = speed[at] ?? 0;
      const goal = target[at] ?? 0;
      if (now === goal && moves === 0) continue;
      if (Math.abs(goal - now) < 0.004 && Math.abs(moves) < 0.05) {
        value[at] = goal;
        speed[at] = 0;
        continue;
      }
      busy = true;
      for (let index = 0; index < slices; index++) {
        moves += (stiffness * (goal - now) - damping * moves) * slice;
        now += moves * slice;
      }
      value[at] = now;
      speed[at] = moves;
    }
    return busy;
  }

  private draw(now = performance.now()) {
    const paint = this.canvas.getContext('2d');
    const { columns, density, left, right, start, height } = this;
    if (!paint) return;
    paint.setTransform(density, 0, 0, density, 0, 0);
    paint.clearRect(0, 0, this.width, height);
    paint.fillStyle = this.ink;
    const middle = height / 2;
    const flows = this.picture.flows && !prefersReducedMotion();
    const crest = mix(left - 90, right + 90, this.flow);
    const { flight } = this;
    const since = flight ? (now - flight.began) / 1000 : 0;
    let flying = false;
    const quiet = new Path2D();
    let any = false;
    const still = prefersReducedMotion();
    const around = this.sky && this.air > 0.001 && !still ? { ...this.sky, air: this.air } : undefined;
    const { parting } = this;
    const apart = parting?.at.value ?? 1;
    const spare = [Math.max(0, parting?.left ?? 0), Math.max(0, parting?.right ?? 0)] as const;
    for (let column = -spare[0]; column < columns + spare[1]; column++) {
      let x = start + column * pitch;
      let grown = 1;
      if (parting) {
        const inside = column - parting.first;
        const pushed = (1 - apart) * pitch;
        if (inside < 0) x += pushed * parting.left;
        else if (inside >= parting.count) x -= pushed * parting.right;
        else {
          x = start + parting.first * pitch + pushed * parting.left + inside * pitch * apart;
          grown = clamp(apart);
        }
      }
      const outside = column < 0 || column >= columns;
      const seen = Math.min(clamp((x - left) / half), clamp((right - x) / half));
      if (seen <= 0) continue;
      const passes = flows ? filled * clamp(1 - Math.abs(x - crest) / 90) : 0;
      for (let row = 0; row < rows; row++) {
        const at = row * columns + column;
        let light = outside ? 0 : clamp(this.value[at] ?? 0, 0, 1.25);
        const kind = outside ? 0 : this.alive[at];
        if (kind && light > 0) light *= still ? 1 : moves(kind, column, row, this.clock);
        if (passes > light) light = passes;
        if (around) {
          const falls = around.air * fallsHere(around.sky, around.day, column, row, this.clock, columns);
          if (falls > light && (column < around.from || column >= around.to)) light = falls;
        }
        const y = middle + (row - 3) * pitch;
        // At both ends the dots get smaller until they are gone. A letter stays whole up to the very edge.
        const here = mix(seen, clamp(Math.min(x - left, right - x) / 8), clamp(light * 1.4));
        const radius = (1.05 + 1.2 * light) * grown * mix(0.45, 1, here);
        if (flight) {
          const off = ((x - flight.from) / Math.max(1, this.width)) * 0.62 + ((at * 7919) % 97) / 97 / 9;
          const run = clamp((since - off) / flightTime);
          if (run < 1) flying = true;
          if (run <= 0) continue;
          const path = 1 - (1 - run) ** 3;
          const swing = Math.sin(run * Math.PI) * (((at * 31) % 23) - 11) * 0.9;
          paint.globalAlpha = Math.min(1, (0.17 + 0.83 * Math.max(light, 1 - run)) * Math.min(1, run * 6)) * mix(1, here, run);
          paint.beginPath();
          paint.arc(mix(flight.from, x, path), mix(middle, y, path) + swing, mix(1.5, radius, run), 0, turn);
          paint.fill();
        } else if (light === 0 && seen === 1 && grown === 1) {
          quiet.moveTo(x + radius, y);
          quiet.arc(x, y, radius, 0, turn);
          any = true;
        } else {
          paint.globalAlpha = Math.min(1, 0.17 + 0.83 * light) * here * grown;
          paint.beginPath();
          paint.arc(x, y, radius, 0, turn);
          paint.fill();
        }
      }
    }
    if (any) {
      paint.globalAlpha = 0.17;
      paint.fill(quiet);
    }
    this.travel.draw(paint, left, right, (cell) => this.lightOf(cell));
    paint.globalAlpha = 1;
    if (flight && !flying && since > 0.2) this.flight = undefined;
  }
}
