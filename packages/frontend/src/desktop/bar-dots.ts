import { dotSigns, dotText } from './bar-glyphs';
import { prefersReducedMotion } from './motion-setting';
import { clamp, frameSeconds, mix } from './spring';

export type DotPicture = {
  /** The first one that has room is shown. */
  texts?: string[];
  sign?: keyof typeof dotSigns;
  /** How far the display is filled from the left, 0 to 1. */
  fill?: number;
  /** Work without a known end passes through the dots. */
  flows?: boolean;
  /** How much of the sign is lit, clockwise from the top. */
  part?: number;
  /** Lights up from its left side instead of its middle. */
  drawn?: boolean;
};

const pitch = 6;
const rows = 7;
const half = pitch * 7;
const stiffness = 420;
const damping = 24;
const filled = 0.44;
const turn = Math.PI * 2;
const flightTime = 0.78;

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

  constructor(private readonly canvas: HTMLCanvasElement) {}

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
    this.ink = getComputedStyle(this.canvas).color || this.ink;
    const room = this.aim.right - this.aim.left;
    const drawn = picture.sign
      ? dotSigns[picture.sign]
      : picture.texts?.map(dotText).find((text) => text && (text[0]?.length ?? 0) * pitch <= room - 20);
    const across = drawn?.[0]?.length ?? 0;
    const first = Math.round(((this.aim.left + this.aim.right) / 2 - this.start) / pitch - (across - 1) / 2);
    const { fill = 0, part = 1 } = picture;
    const key = [drawn?.join(''), first, fill.toFixed(3), part.toFixed(3), picture.flows].join();
    if (key === this.shown && !now) return;
    const same = this.shown.split(',')[0]?.length === drawn?.join('').length && (part < 1 || fill > 0);
    this.shown = key;
    const end = mix(this.aim.left, this.aim.right, fill);
    for (let row = 0; row < rows; row++)
      for (let column = 0; column < this.columns; column++) {
        const at = row * this.columns + column;
        const inside = column - first;
        let light = fill > 0 && this.start + column * pitch < end ? filled : 0;
        if (across && inside >= -2 && inside < across + 2) {
          light = 0;
          if (drawn?.[row]?.[inside] === '#') light = part < 1 && this.angle(inside, row, across) > part ? 0.3 : 1;
        }
        if (this.target[at] === light) continue;
        this.target[at] = light;
        const away = picture.drawn ? inside * 0.028 : Math.abs(inside - across / 2) * 0.007;
        this.wait[at] = now || !light || same ? 0 : Math.max(0, away) + Math.abs(row - 3) * 0.008;
      }
    if (now) {
      this.value.set(this.target);
      this.speed.fill(0);
      this.wait.fill(0);
    }
    this.draw();
    this.wake();
  }

  /** The dots of the setup ended in the mark. From there they run on into the bar. */
  arrive(from: number) {
    if (prefersReducedMotion() || !this.columns) return;
    this.flight = { from, began: performance.now() };
    this.value.set(this.target);
    this.wake();
  }

  /** Lets the picture come up again, as when the bar appears. */
  replay() {
    if (prefersReducedMotion()) return;
    this.value.fill(0);
    this.speed.fill(0);
    this.target.fill(0);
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
    let busy = flows || this.flight !== undefined;
    if (flows) this.flow = (this.flow + seconds / 2.6) % 1;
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
    for (let column = 0; column < columns; column++) {
      const x = start + column * pitch;
      const seen = Math.min(clamp((x - left) / half), clamp((right - x) / half));
      if (seen <= 0) continue;
      const passes = flows ? filled * clamp(1 - Math.abs(x - crest) / 90) : 0;
      for (let row = 0; row < rows; row++) {
        const at = row * columns + column;
        let light = clamp(this.value[at] ?? 0, 0, 1.25);
        if (passes > light) light = passes;
        const y = middle + (row - 3) * pitch;
        const radius = 1.05 + 1.2 * light;
        if (flight) {
          const off = ((x - flight.from) / Math.max(1, this.width)) * 0.62 + ((at * 7919) % 97) / 97 / 9;
          const run = clamp((since - off) / flightTime);
          if (run < 1) flying = true;
          if (run <= 0) continue;
          const path = 1 - (1 - run) ** 3;
          const swing = Math.sin(run * Math.PI) * (((at * 31) % 23) - 11) * 0.9;
          paint.globalAlpha = Math.min(1, (0.17 + 0.83 * Math.max(light, 1 - run)) * Math.min(1, run * 6)) * mix(1, seen, run);
          paint.beginPath();
          paint.arc(mix(flight.from, x, path), mix(middle, y, path) + swing, mix(1.5, radius, run), 0, turn);
          paint.fill();
        } else if (light === 0 && seen === 1) {
          quiet.moveTo(x + radius, y);
          quiet.arc(x, y, radius, 0, turn);
          any = true;
        } else {
          paint.globalAlpha = Math.min(1, 0.17 + 0.83 * light) * (light > 0.7 ? Math.min(1, seen * 2.4) : seen);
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
    paint.globalAlpha = 1;
    if (flight && !flying && since > 0.2) this.flight = undefined;
  }
}
