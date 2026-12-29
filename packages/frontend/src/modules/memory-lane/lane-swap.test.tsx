import { fireEvent } from '@testing-library/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LaneScene } from './lane-scene';
import type { LaneSource } from './lane-source';
import { useMemoryLane } from './use-memory-lane';

const motion = vi.hoisted(() => ({ reduced: false }));
vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ resolvedMode: 'dark' }) }));
vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => motion.reduced }));

const source = {
  history: { moments: [{ id: 'a', at: 3000, why: 'schedule', whole: true, addedBytes: 1, apps: [] }], restore: null, run: null },
  operator: true,
  proof: { restore: false, files: false, code: false },
  serverName: 'Atlas',
  appName: (urn: string) => urn,
  appIcon: (urn: string) => urn,
  present: [],
} as unknown as LaneSource;
const gone = vi.fn();
function Lane() {
  return <LaneScene lane={useMemoryLane(source, { onLeave: gone })} />;
}

type Played = { on: Element; frames: Keyframe[]; options: KeyframeAnimationOptions; currentTime: number; reversed: boolean; end: () => void };
let played: Played[];
let root: Root;
const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const app = () => document.getElementById('root') as HTMLElement;
const of = (element: Element | null) => played.filter(({ on }) => on === element);
const moves = ({ frames }: Played) => frames.some((frame) => 'transform' in frame);

beforeEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  motion.reduced = false;
  played = [];
  gone.mockClear();
  document.body.innerHTML = '<div id="root"><div class="desktop"><i class="once"></i><i class="ring"></i></div></div><div id="here"></div>';
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Element.prototype.animate = function (this: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
    let end: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      end = resolve;
    });
    const entry = {
      on: this,
      frames,
      options,
      currentTime: 0,
      reversed: false,
      end: () => end(),
      finished,
      play() {
        entry.currentTime = 100;
      },
      pause() {},
      cancel() {},
      finish: () => end(),
      reverse() {
        entry.reversed = true;
      },
    };
    played.push(entry);
    return entry as unknown as Animation;
  } as never;
  root = createRoot(document.querySelector('#here') as Element);
});
afterEach(() => {
  root.unmount();
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, 'animate');
  Reflect.deleteProperty(Element.prototype, 'getAnimations');
});
async function open() {
  root.render(<Lane />);
  await vi.waitFor(() => expect(document.querySelector('.ml-card')).not.toBeNull());
}

it('shrinks the page over a lane that is dark from the start, and fades it over its copy', async () => {
  await open();
  expect(of(document.querySelector('.ml-space[aria-hidden]'))).toEqual([]);
  const [lift] = of(app());
  if (!lift) throw new Error('The page did not move');
  await vi.waitFor(() => expect(lift.currentTime).toBeGreaterThan(0));
  lift.end();
  await vi.waitFor(() => expect(of(app())).toHaveLength(2));
  const swap = of(app())[1];
  expect(swap?.frames).toEqual([{ opacity: 1 }, { opacity: 0 }]);
  expect(app()).toHaveClass('ml-lift');
  swap?.end();
  await vi.waitFor(() => expect(app()).not.toHaveClass('ml-lift'));

  fireEvent.keyDown(document, { key: 'Escape' });
  const [grow, back] = of(app()).slice(2);
  // The browser needs a moment to paint a page nobody could see.
  expect(back?.frames).toEqual([{ opacity: 0.01 }, { opacity: 1 }]);
  expect(back?.options.delay).toBeGreaterThan(0);
  expect(grow && moves(grow)).toBe(true);
  expect(grow?.options.delay).toBe(Number(back?.options.delay) + Number(back?.options.duration));
  expect(of(document.querySelector('.ml-space[aria-hidden]'))).toEqual([]);
});

it('only ever moves the page, so the browser never has to draw it again on the way', async () => {
  await open();
  const [lift] = of(app());
  await vi.waitFor(() => expect(lift?.currentTime).toBeGreaterThan(0));
  lift?.end();
  await vi.waitFor(() => expect(of(app())).toHaveLength(2));
  of(app())[1]?.end();
  await vi.waitFor(() => expect(app()).not.toHaveClass('ml-lift'));
  fireEvent.keyDown(document, { key: 'Escape' });
  const animated = of(app()).map(({ frames }) => frames.map((frame) => Object.keys(frame)));
  expect(animated).toEqual([
    [['transform'], ['transform']],
    [['opacity'], ['opacity']],
    [['transform'], ['transform']],
    [['opacity'], ['opacity']],
  ]);
});

it('turns around where the page is when it is left while it opens', async () => {
  await open();
  const [lift] = of(app());
  await vi.waitFor(() => expect(lift?.currentTime).toBeGreaterThan(0));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(lift?.reversed).toBe(true);
  expect(of(app())).toHaveLength(1);
  lift?.end();
  await vi.waitFor(() => expect(gone).toHaveBeenCalledOnce());
});

it('goes on from the fade it interrupts, and keeps the copy away from the keyboard', async () => {
  await open();
  expect(document.querySelector('.ml-now-copy')).toHaveAttribute('inert');
  const [lift] = of(app());
  await vi.waitFor(() => expect(lift?.currentTime).toBeGreaterThan(0));
  lift?.end();
  await vi.waitFor(() => expect(of(app())).toHaveLength(2));
  app().style.opacity = '0.8';
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(of(app())[3]?.frames).toEqual([{ opacity: 0.8 }, { opacity: 1 }]);
  root.render(null);
  await vi.waitFor(() => expect(document.querySelector('.ml')).toBeNull());
  of(app())[2]?.end();
  await new Promise((done) => setTimeout(done, 20));
  expect(gone).not.toHaveBeenCalled();
});

it('continues the animations of the page in its copy instead of starting them again', async () => {
  const animation = (target: Element, animationName: string, endTime: number, currentTime: number) => ({
    animationName,
    currentTime,
    effect: { target, pseudoElement: null, getComputedTiming: () => ({ endTime }) },
    finish: vi.fn(),
  });
  const ring = animation(document.querySelector('#root .ring') as Element, 'turn', Number.POSITIVE_INFINITY, 750);
  let copies: ReturnType<typeof animation>[] = [];
  Element.prototype.getAnimations = function (this: Element) {
    if (this.closest('#root')) return [ring] as never;
    copies = [
      animation(this.querySelector('.once') as Element, 'arrive', 400, 0),
      animation(this.querySelector('.ring') as Element, 'turn', Number.POSITIVE_INFINITY, 0),
    ];
    return copies as never;
  };
  await open();
  expect(copies[0]?.finish).toHaveBeenCalledOnce();
  expect(copies[1]?.finish).not.toHaveBeenCalled();
  expect(copies[1]?.currentTime).toBe(750);
});

it('fades the lane over the standing page with less motion, so nothing behind them shows through', async () => {
  motion.reduced = true;
  await open();
  const [hide] = of(app());
  expect(hide?.options.delay).toBe(of(document.querySelector('.ml'))[0]?.options.duration);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(of(app())).toHaveLength(1);
});
