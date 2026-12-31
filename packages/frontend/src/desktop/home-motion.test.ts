import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { sectionMotionTiming, sectionTravel, sectionTravelEasing } from './section-motion-geometry';

const source = new Bun.Transpiler({ loader: 'ts' }).transformSync(
  readFileSync(new URL('./home-motion.ts', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/^export /gm, ''),
);

function fixture({ startup = true, fromWorkspace = false, reduced = false, lowEffects = false, startupStyle = false, globe = false } = {}) {
  const events = new Map<string, () => void>();
  const calls: {
    name: string;
    frames: Keyframe[];
    options: KeyframeAnimationOptions;
    animation: { startTime: number | null; cancelled: boolean };
  }[] = [];
  const timeline = { currentTime: 100 };
  let observer: ((records: { addedNodes: Tile[] }[]) => void) | undefined;
  let connected = false;
  let cover = startup;
  let revealing = false;
  let frame: (() => void) | undefined;
  let cleanup: (() => void) | undefined;
  const refs: { current: unknown }[] = [];
  let refIndex = 0;
  const startupCover = { hasAttribute: () => revealing, getAttribute: () => (fromWorkspace ? 'loading' : 'signing-in') };

  class Tile {
    dataset: DOMStringMap = {};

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
      const animation = {
        startTime: null,
        finished: new Promise<void>(() => {}),
        cancelled: false,
        cancel() {
          this.cancelled = true;
        },
      };
      calls.push({ name: this.name, frames, options, animation });
      return animation;
    }
  }

  const widget = new Tile('workspace-widget', 30, 80);
  const heading = new Tile('workspace-heading', 30, 12);
  const tiles = [widget, heading];
  const view = {
    animate: Tile.prototype.animate.bind(new Tile('desktop-view-home', 0, 0)),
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
      querySelector: (selector: string) => (selector === '#desktop-content' ? root : cover ? startupCover : null),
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
    insideGlobe: () => globe,
    useRef: (value: unknown) => {
      const ref = refs[refIndex] ?? { current: value };
      refs[refIndex] = ref;
      refIndex++;
      return ref;
    },
    useLayoutEffect: (effect: () => (() => void) | undefined) => {
      cleanup = effect();
    },
    sectionMotionTiming,
    sectionTravel,
    sectionTravelEasing,
    useHomeMotion: undefined as unknown as (key: string, active: boolean, startupStyle: boolean, direction: number) => void,
  };
  runInNewContext(source, runtime);
  const mountHome = runtime.useHomeMotion;
  mountHome('home', true, startupStyle, -1);
  return {
    calls,
    render(key: string, active = true, opening = startupStyle) {
      cleanup?.();
      cleanup = undefined;
      refIndex = 0;
      mountHome(key, active, opening, -1);
    },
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

test('workspace reveal lifts glass and apps gently without the sign-in rotation', () => {
  const home = fixture({ fromWorkspace: true });
  home.addApp(100, 120);
  home.reveal();
  expect(home.calls.map(({ frames }) => frames[0]?.transform)).toEqual(['translateY(18px)', 'translateY(18px)', 'translateY(6px)']);
  expect(home.calls[0]?.frames[0]?.opacity).toBeUndefined();
  expect(home.calls[0]?.frames.map((frame) => frame['--widget-wallpaper-inset'])).toEqual(['-80px auto auto -30px', '-80px auto auto -30px']);
  expect(home.calls[2]?.frames[0]?.opacity).toBe(0);
  expect(home.calls.every(({ options }) => Number(options.duration) + Number(options.delay) < 700)).toBe(true);
  home.cleanup();
});

test('cards that come in the ball make no entrance of their own', () => {
  const home = fixture({ fromWorkspace: true, globe: true });
  home.addApp(100, 120);
  home.reveal();
  expect(home.calls).toHaveLength(0);
  home.cleanup();
});

test('Home surfaces and individually staggered visible app entries start at reveal with the Stable motion', () => {
  const home = fixture();
  home.addApp(100, 120);
  home.addApp(340, 120);
  home.addApp(100, 900);
  expect(home.calls).toHaveLength(0);
  home.reveal();
  expect(home.calls.map(({ name }) => name)).toEqual(['workspace-widget', 'workspace-heading', 'workspace-app-entry', 'workspace-app-entry']);
  expect(home.calls.map(({ animation }) => animation.startTime)).toEqual([100, 100, 100, 100]);
  expect(home.calls.map(({ options }) => options.duration)).toEqual([760, 760, 580, 580]);
  expect(home.calls[2]?.frames[0]).toEqual({
    opacity: 0,
    transform: 'perspective(1100px) translate3d(60.50000000000001px, 12px, -32px) rotateY(-6deg)',
  });
  expect(home.calls[1]?.frames[0]?.opacity).toBe(0);
  expect(home.calls[0]?.frames[0]?.opacity).toBeUndefined();
  expect(home.calls[0]?.frames.map((frame) => frame['--widget-wallpaper-inset'])).toEqual(['-80px auto auto -30px', '-80px auto auto -30px']);
  expect(home.calls.every(({ options }) => options.easing === 'cubic-bezier(.2, .7, .2, 1)')).toBe(true);
  expect(Number(home.calls[2]?.options.delay)).toBeGreaterThan(95);
  expect(Number(home.calls[2]?.options.delay)).toBeLessThan(Number(home.calls[3]?.options.delay));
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

test('re-entering the Home effect during one startup preserves running entrances and animates only new tiles', () => {
  const home = fixture();
  home.addApp(100, 100);
  home.reveal();
  home.render('home-replaced');
  home.reveal();
  home.render('home-replaced', false);
  home.render('home-replaced', true, true);
  expect(home.calls).toHaveLength(3);
  expect(home.calls.every(({ animation }) => !animation.cancelled)).toBe(true);
  home.addApp(200, 100, 550);
  expect(home.calls).toHaveLength(4);
  expect(home.calls[3]?.animation.startTime).toBe(550);
  home.cleanup();
});

test('settling a startup does not replay Home, and leaving and returning can animate the same retained page', () => {
  const home = fixture();
  home.reveal();
  home.settle();
  home.render('home');
  expect(home.calls).toHaveLength(2);
  home.render('settings', false);
  home.render('home', true, true);
  expect(home.calls).toHaveLength(4);
  expect(home.calls[2]?.options.duration).toBe(760);
  home.cleanup();
  expect(home.calls[2]?.animation.cancelled).toBe(true);
});

test('Home returns on one clock without isolating glass or replaying widget changes', () => {
  const home = fixture({ startup: false });
  expect(home.calls.map(({ name }) => name)).toEqual(['desktop-view-home']);
  expect(home.calls[0]?.options.duration).toBe(sectionMotionTiming.travel);
  expect(home.calls[0]?.frames.every((frame) => frame.opacity === undefined)).toBe(true);
  expect(home.calls[0]?.frames).toEqual([{ left: '-20px' }, { left: '0px' }]);
  home.addApp(100, 100);
  expect(home.calls).toHaveLength(1);
  home.render('apps', false);
  expect(home.calls[0]?.animation.cancelled).toBe(true);
  home.cleanup();
});

test('explicit workspace entry keeps its opening motion', () => {
  const home = fixture({ startup: false, startupStyle: true });
  expect(home.calls.map(({ name }) => name)).toEqual(['workspace-widget', 'workspace-heading']);
  expect(home.calls[0]?.options.duration).toBe(760);
  home.addApp(100, 100);
  expect(home.calls).toHaveLength(2);
  home.cleanup();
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
