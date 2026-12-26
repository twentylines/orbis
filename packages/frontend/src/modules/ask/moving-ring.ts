import { prefersReducedMotion } from '@/desktop/motion-setting';
import { frameSeconds } from '@/desktop/spring';
import { createRing } from './ask-ring';

/** One ring of light for the field and the card that grows out of it. It moves between them without going out. */
export class MovingRing {
  readonly element = document.createElement('span');
  private readonly canvas = document.createElement('canvas');
  private light: ReturnType<typeof createRing> | undefined;
  private frame = 0;
  private last = 0;
  private time = 0;
  private front = 0;
  private power = 0;
  private wanted = 0;
  private radius = 12;

  constructor() {
    this.element.className = 'ask-ring';
    this.element.setAttribute('aria-hidden', 'true');
    this.element.append(this.canvas);
  }

  seat(host: HTMLElement | null, radius: number) {
    this.radius = radius;
    if (host && this.element.parentElement !== host) host.append(this.element);
    this.draw();
  }

  /** How bright it is, or 0 to let it go out. */
  shine(power: number) {
    if (this.wanted === power) return;
    this.wanted = power;
    if (power && prefersReducedMotion()) this.light = null;
    if (power && this.light === undefined) this.light = createRing(this.canvas);
    if (!this.light) {
      this.element.className = 'ask-ring-plain';
      this.canvas.remove();
      this.element.toggleAttribute('data-on', power > 0);
      return;
    }
    if (power) {
      this.light.prepare();
      if (this.power < 0.02) this.front = this.power = 0;
    }
    if (this.frame) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number) => {
    const seconds = frameSeconds(now, this.last);
    this.last = now;
    this.time += seconds;
    if (this.wanted) this.front += (1.2 - this.front) * Math.min(1, seconds * 5.2);
    this.power += (this.wanted - this.power) * Math.min(1, seconds * (this.wanted ? 10 : 2.6));
    if (!this.wanted && this.power * this.front < 0.004) {
      this.power = 0;
      this.light?.clear();
      this.frame = 0;
      return;
    }
    this.draw();
    this.frame = requestAnimationFrame(this.tick);
  };

  /** Whoever changes the size of its seat calls this in the same frame. */
  draw(radius = this.radius) {
    this.radius = radius;
    if (this.light && this.power > 0) this.light.draw(this.time, this.front, this.power, radius);
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.light?.dispose();
    this.light = undefined;
    this.element.remove();
  }
}
