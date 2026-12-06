import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { dockMotionDuration, sectionMotionEasing } from './section-motion-geometry';

const source = new Bun.Transpiler({ loader: 'ts' }).transformSync(
  readFileSync(new URL('./home-motion.ts', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/^export /gm, ''),
);

function fixture({ startup = true, reduced = false, lowEffects = false, startupStyle = false } = {}) {
  const events = new Map<string, () => void>();
  const calls: { name: string; frames: Keyframe[]; options: KeyframeAnimationOptions; animation: { startTime: number | null } }[] = [];
  const timeline = { currentTime: 100 };
  let observer: ((records: { addedNodes: Tile[] }[]) => void) | undefined;
  let connected = false;
  let cover = startup;
  let revealing = false;
  let frame: (() => void) | undefined;
  let cleanup: (() => void) | undefined;

  class Tile {
    constructor(
      readonly name: string,
      readonly left: number,
      readonly top: number,
      readonly parentElement?: Tile,
    ) {}

    matches(selector: string) {
      return selector.split(', ').includes(`.${this.name}`);
    }

    closest(selector: string) {
      return this.matches(selector) ? this : undefined;
    }

    querySelector() {
      return null;
    }

    getBoundingClientRect() {
      return { left: this.left, top: this.top, right: this.left + 100, bottom: this.top + 70, width: 100, height: 70 };
    }

    animate(frames: Keyframe[], options: KeyframeAnimationOptions) {
      const animation = { startTime: null, finished: new Promise<void>(() => {}), cancel() {} };
      calls.push({ name: this.name, frames, options, animation });
      return animation;
    }
  }

  const widget = new Tile('workspace-widget', 30, 80);
  const heading = new Tile('workspace-heading', 30, 12);
  const tiles = [widget, heading];
  const view = {
    dataset: {},
    querySelectorAll: (selector: string) => tiles.filter((tile) => tile.matches(selector)),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 720 }),
    contains: (tile: Tile) => tiles.includes(tile),
  };
  const root = { querySelector: () => view };
  const runtime = {
    document: {
      documentElement: { dataset: { orbisEffects: lowEffects ? 'low' : undefined } },
      timeline,
      querySelector: (selector: string) => (selector === '#desktop-content' ? root : cover ? { hasAttribute: () => revealing } : null),
    },
    window: {
      addEventListener: (name: string, listener: () => void) => events.set(name, listener),
      removeEventListener: (name: string) => events.delete(name),
    },
    MutationObserver: class {
      constructor(change: typeof observer) {
        observer = change;
      }
      observe() {
        connected = true;
      }
      disconnect() {
        connected = false;
      }
    },
    requestAnimationFrame: (callback: () => void) => {
      frame = callback;
      return 1;
    },
    cancelAnimationFrame: () => {
      frame = undefined;
    },
    Element: Tile,
    innerWidth: 1200,
    innerHeight: 720,
    prefersReducedMotion: () => reduced,
    useRef: (value: unknown) => ({ current: value }),
    useLayoutEffect: (effect: () => (() => void) | undefined) => {
      cleanup = effect();
    },
    dockMotionDuration,
    sectionMotionEasing,
    useHomeMotion: undefined as unknown as (key: string, active: boolean, startupStyle: boolean, direction: number) => void,
  };
  runInNewContext(source, runtime);
  const mountHome = runtime.useHomeMotion;
  mountHome('home', true, startupStyle, -1);
  return {
    calls,
    reveal() {
      revealing = true;
      events.get('orbis-startup-reveal')?.();
    },
    settle() {
      cover = false;
    },
    addApp(left: number, top: number, now = timeline.currentTime) {
      timeline.currentTime = now;
      const tile = new Tile('workspace-app-entry', left, top, widget);
      tiles.push(tile);
      if (connected) observer?.([{ addedNodes: [tile] }]);
      frame?.();
    },
    cleanup: () => cleanup?.(),
  };
}

test('Home surfaces and individually staggered visible app entries start at reveal with transform-only keyframes', () => {
  const home = fixture();
  home.addApp(100, 120);
  home.addApp(340, 120);
  home.addApp(100, 900);
  expect(home.calls).toHaveLength(0);
  home.reveal();
  expect(home.calls.map(({ name }) => name)).toEqual(['workspace-widget', 'workspace-heading', 'workspace-app-entry', 'workspace-app-entry']);
  expect(home.calls.map(({ animation }) => animation.startTime)).toEqual([100, 100, 100, 100]);
  expect(home.calls[2]?.options.duration).toBe(960);
  expect(Number(home.calls[2]?.options.delay)).toBeLessThan(Number(home.calls[3]?.options.delay));
  expect(home.calls.every(({ frames }) => frames.every((frame) => Object.keys(frame).join() === 'transform'))).toBe(true);
  home.reveal();
  expect(home.calls).toHaveLength(4);
  home.cleanup();
});

test('late startup mounts receive a fresh clock and settled app changes get no entrance', () => {
  const home = fixture();
  home.reveal();
  home.addApp(100, 100, 1200);
  expect(home.calls).toHaveLength(3);
  expect(home.calls[2]?.animation.startTime).toBe(1200);
  home.settle();
  home.addApp(240, 100, 1800);
  home.addApp(400, 100, 2000);
  expect(home.calls).toHaveLength(3);
  home.cleanup();
});

test('normal and explicit Home navigation retain broad motion without replaying app changes', () => {
  for (const startupStyle of [false, true]) {
    const home = fixture({ startup: false, startupStyle });
    expect(home.calls.map(({ name }) => name)).toEqual(['workspace-widget', 'workspace-heading']);
    expect(home.calls[0]?.options.duration).toBe(startupStyle ? 1000 : dockMotionDuration);
    if (!startupStyle) expect(home.calls[0]?.frames[0]?.transform).toBe('translateX(-40px)');
    home.addApp(100, 100);
    expect(home.calls).toHaveLength(2);
    home.cleanup();
  }
});

test('reduced motion and low effects do not start any Home entrance', () => {
  for (const settings of [{ reduced: true }, { lowEffects: true }]) {
    const home = fixture(settings);
    home.addApp(100, 100);
    home.reveal();
    expect(home.calls).toHaveLength(0);
    home.cleanup();
  }
});
