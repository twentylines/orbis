import { prefersReducedMotion } from '@/desktop/motion-setting';
import { frameSeconds, type Spring } from '@/desktop/spring';

export type Part = { springs: () => Iterable<Spring>; draw: () => void; before?: () => boolean };
export type Frames = ReturnType<typeof createFrames>;

/** One loop for everything that moves in the editor, so that no part is drawn a frame behind another. */
export function createFrames() {
  const parts = new Set<Part>();
  const rests = new Set<() => void>();
  const settles = new Set<() => void>();
  let request = 0;
  let last = 0;
  const draw = () => {
    for (const part of parts) part.draw();
  };
  const frame = (now: number) => {
    const seconds = frameSeconds(now, last);
    const still = prefersReducedMotion();
    last = now;
    let moving = false;
    for (const part of parts) if (part.before?.()) moving = true;
    for (const settle of settles) settle();
    settles.clear();
    for (const part of parts) for (const spring of part.springs()) if (spring.step(seconds, still)) moving = true;
    draw();
    request = moving ? requestAnimationFrame(frame) : 0;
    if (moving) return;
    for (const rest of rests) rest();
    rests.clear();
  };
  const wake = () => {
    if (request) return;
    last = performance.now();
    request = requestAnimationFrame(frame);
  };
  return {
    wake,
    draw,
    add(part: Part) {
      parts.add(part);
      return () => {
        parts.delete(part);
      };
    },
    /** Runs once, when the next frame knows where everything is going. */
    settle(then: () => void) {
      settles.add(then);
      wake();
      return () => {
        settles.delete(then);
      };
    },
    /** Runs once everything has come to rest. */
    rest(then: () => void) {
      rests.add(then);
      wake();
      return () => {
        rests.delete(then);
      };
    },
    stop() {
      cancelAnimationFrame(request);
      request = 0;
      parts.clear();
      rests.clear();
    },
  };
}
