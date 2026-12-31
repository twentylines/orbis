import { useEffect, useRef, useState, type RefObject } from 'react';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import type { WakeState } from './wake-button';
import { WakeSpace } from './wake-space';

export const wakeArrivalKey = 'orbis-wake-arrival';
/** Milliseconds after which the way out of the scene is kept again, until the page is gone. */
const keepAt = [0, 130, 290, 600];

const linesOf = (star: Element) =>
  Array.from(star.parentElement?.querySelectorAll('.modal-title, .recovery-scene-detail, .recovery-scene-actions') ?? []);
const boxOf = (line: Element) => {
  const range = document.createRange();
  range.selectNodeContents(line);
  return range.getBoundingClientRect();
};
const picture = (width: number, height: number) => {
  const context = Object.assign(document.createElement('canvas'), { width: Math.round(width), height: Math.round(height) }).getContext('2d');
  if (!context) throw new Error('No canvas');
  return context;
};

/** The last picture of the scene and its words, so that the first one of the dashboard goes on from there. */
function keep(surface: HTMLCanvasElement, star: Element, { reach, sink, roll }: WakeSpace['shape']) {
  const { clientWidth: width, clientHeight: height } = surface;
  const at = star.getBoundingClientRect();
  const scale = Math.min(1, 1280 / width);
  const view = picture(width * scale, height * scale);
  view.fillRect(0, 0, view.canvas.width, view.canvas.height);
  view.drawImage(surface, 0, 0, view.canvas.width, view.canvas.height);
  const ratio = Math.min(2, devicePixelRatio);
  const lines = linesOf(star).slice(0, 2);
  const boxes = lines.map(boxOf);
  const top = Math.min(...boxes.map((box) => box.top));
  const words = picture(width * ratio, (Math.max(...boxes.map((box) => box.bottom)) - top) * ratio);
  words.scale(ratio, ratio);
  words.textAlign = 'center';
  lines.forEach((line, index) => {
    const box = boxes[index];
    const { font, color, letterSpacing } = getComputedStyle(line);
    // A reason in several lines would be drawn as one.
    if (!box || box.height > Number.parseFloat(getComputedStyle(line).fontSize) * 2) return;
    Object.assign(words, { font, fillStyle: color, letterSpacing: letterSpacing === 'normal' ? '0px' : letterSpacing });
    const text = line.textContent ?? '';
    const { fontBoundingBoxAscent: above, fontBoundingBoxDescent: below } = words.measureText(text);
    words.fillText(text, box.left + box.width / 2, box.top - top + (box.height + above - below) / 2);
  });
  const urls = [view.canvas.toDataURL('image/jpeg', 0.85), words.canvas.toDataURL()];
  sessionStorage.setItem(wakeArrivalKey, [Date.now(), Math.round(at.top + at.height / 2), top, ...urls, reach, sink, roll].join(' '));
}

function coloursOf(element: Element) {
  const context = picture(1, 1);
  context.fillStyle = getComputedStyle(element).color;
  context.fillRect(0, 0, 1, 1);
  const light = Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3), (value) => value / 255) as [number, number, number];
  // The light is 42 % of the colour of the desktop in white.
  const tint = light.map((value) => Math.max(0.05, (value - 0.58) / 0.42)) as [number, number, number];
  return { light, tint };
}

/** Lets the scene run while something moves in it, and answers whether this browser can show it. */
export function useWakeSpace({
  canvas,
  button,
  state,
  step,
  wide,
}: {
  canvas: RefObject<HTMLCanvasElement | null>;
  button: RefObject<HTMLButtonElement | null>;
  state: WakeState;
  step: number;
  wide: boolean;
}) {
  const [ready, setReady] = useState(false);
  const reduced = useReducedMotion();
  const now = useRef({ state, step });
  const run = useRef<() => void>(undefined);
  const redraw = useRef<() => WakeSpace['shape'] | undefined>(undefined);
  now.current = { state, step };

  useEffect(() => {
    const surface = canvas.current;
    const star = button.current;
    if (!wide || !surface || !star) return;
    const still = reduced || prefersReducedMotion() || document.documentElement.dataset.orbisEffects === 'low';
    let space: WakeSpace | undefined;
    let observer: ResizeObserver | undefined;
    let frame = 0;
    let last = 0;
    let slow = 0;
    let quality = 1;
    let stale = false;
    let shown: string | undefined;
    const give = () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      surface.removeEventListener('webglcontextlost', give);
      space?.stop(!surface.isConnected);
      space = undefined;
      setReady(false);
    };
    const place = () => {
      const { clientWidth: width, clientHeight: height } = surface;
      const at = star.getBoundingClientRect();
      const lines = linesOf(star).map(boxOf);
      const left = Math.min(...lines.map((line) => line.left), width / 2);
      const right = Math.max(...lines.map((line) => line.right), width / 2);
      const top = Math.min(...lines.map((line) => line.top), height);
      const bottom = Math.max(...lines.map((line) => line.bottom), top);
      space?.place({
        width,
        height,
        ratio: Math.min(devicePixelRatio, 2, Math.sqrt(2_600_000 / Math.max(1, width * height))) * quality,
        focus: { x: at.left + at.width / 2, y: at.top + at.height / 2 },
        words: { x: (left + right) / 2, y: (top + bottom) / 2, width: (right - left) / 2, height: (bottom - top) / 2 },
        moon: at.width * 0.342,
      });
    };
    const paint = (time: number) => {
      frame = 0;
      if (!space) return;
      const passed = last ? time - last : 1000 / 60;
      last = time;
      try {
        const { state, step } = now.current;
        const moves = space.move(Math.min(0.05, passed / 1000), state, step);
        // A weak graphics chip gets fewer pixels, not fewer frames.
        slow = passed > 21 && passed < 400 ? slow + (passed > 45 ? 3 : 1) : Math.max(0, slow - 0.5);
        if (slow > 24 && passed > 45) return give();
        const weak = slow > 12 && quality > 0.4;
        if (weak) {
          quality *= 0.78;
          slow = 0;
        }
        if (weak || stale) place();
        stale = false;
        space.draw();
        if (moves) frame = requestAnimationFrame(paint);
        else last = 0;
      } catch {
        give();
      }
    };
    const start = () => {
      if (!space) return;
      const { state, step } = now.current;
      stale = true;
      if (!still) {
        if (!frame) frame = requestAnimationFrame(paint);
        return;
      }
      const picture = `${state === 'asleep'}${step}`;
      if (picture !== shown) space.rest(state !== 'asleep', step);
      shown = picture;
      place();
      space.draw();
    };
    // The page is there first, the scene comes to it.
    frame = requestAnimationFrame(() => {
      frame = 0;
      try {
        const { light, tint } = coloursOf(star);
        space = new WakeSpace(surface, light, tint);
        surface.addEventListener('webglcontextlost', give);
        place();
        space.draw();
        observer = new ResizeObserver(start);
        observer.observe(surface);
        run.current = start;
        redraw.current = () => {
          space?.draw();
          return space?.shape;
        };
        setReady(true);
      } catch {
        give();
      }
    });
    return () => {
      run.current = undefined;
      redraw.current = undefined;
      give();
    };
  }, [canvas, button, wide, reduced]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new state or step starts the scene again
  useEffect(() => run.current?.(), [state, step, ready]);
  useEffect(() => {
    if (state !== 'ending' || !ready) return;
    // The dashboard was asked for already. This happens while it comes.
    const timers = keepAt.map((time) =>
      setTimeout(() => {
        const [surface, star] = [canvas.current, button.current];
        try {
          if (!surface || !star) return;
          const shape = redraw.current?.();
          if (shape) keep(surface, star, shape);
        } catch {
          // The dashboard then starts without the light.
        }
      }, time),
    );
    return () => timers.forEach(clearTimeout);
  }, [canvas, button, state, ready]);
  return ready;
}
