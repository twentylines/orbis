import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = new Bun.Transpiler({ loader: 'ts' }).transformSync(
  readFileSync(new URL('./theme-motion.ts', import.meta.url), 'utf8')
    .replace(/^import .*;\n/, '')
    .replace(/^export /gm, ''),
);
function environment({ reduced = false, supportsLiveColours = true, modeFade = false, webkit = false } = {}) {
  const properties = new Map([
    ['--desktop-accent', '#123456'],
    ['--desktop-pane-filter', 'blur(36px)'],
  ]);
  const animations: { frames: Record<string, string>[]; options: { duration: number }; cancelled: boolean; finish: () => void }[] = [];
  const root = {
    dataset: {} as Record<string, string>,
    animate: (frames: Record<string, string>[], options: { duration: number }) => {
      const animation = { frames, options, cancelled: false, finish: () => {} };
      const finished = new Promise<void>((resolve) => {
        animation.finish = resolve;
      });
      animations.push(animation);
      return {
        finished,
        cancel() {
          animation.cancelled = true;
        },
      };
    },
  };
  let snapshots = 0;
  const runtime = {
    document: {
      documentElement: root,
      startViewTransition(commit: () => void) {
        snapshots++;
        if (!modeFade) throw new Error('View transitions unavailable');
        return { finished: Promise.resolve().then(commit), skipTransition() {} };
      },
    },
    CSS: supportsLiveColours ? { registerProperty() {}, supports: (name: string) => webkit && name === '-webkit-backdrop-filter' } : undefined,
    prefersReducedMotion: () => reduced,
    getComputedStyle: () => ({ getPropertyValue: (name: string) => properties.get(name) ?? '' }),
    transitionAppearance: undefined as unknown as (
      apply: () => void,
      animate: boolean,
      identity?: string,
      mode?: 'light' | 'dark',
      preset?: string,
    ) => void,
  };
  runInNewContext(source, runtime);
  return { run: runtime.transitionAppearance, snapshots: () => snapshots, animations, root, properties };
}

test('first paint and reduced motion apply synchronously without animation', () => {
  for (const reduced of [false, true]) {
    const e = environment({ reduced });
    e.run(() => e.properties.set('--desktop-accent', '#abcdef'), reduced);
    expect(e.properties.get('--desktop-accent')).toBe('#abcdef');
    expect(e.snapshots()).toBe(0);
    expect(e.animations).toHaveLength(0);
  }
});

test('applies immediately and animates only changed live colours even when snapshots are available', async () => {
  const e = environment();
  e.run(() => {
    e.properties.set('--desktop-accent', '#abcdef');
    e.properties.set('--desktop-pane-filter', 'blur(24px)');
  }, true);
  expect(e.properties.get('--desktop-accent')).toBe('#abcdef');
  expect(e.properties.get('--desktop-pane-filter')).toBe('blur(24px)');
  expect(e.snapshots()).toBe(0);
  expect(e.animations).toHaveLength(1);
  expect(e.animations[0]?.frames).toEqual([{ '--desktop-accent': '#123456' }, { '--desktop-accent': '#abcdef' }]);
  expect(e.animations[0]?.options.duration).toBe(260);
  expect(e.root.dataset.orbisPaletteMotion).toBe('true');
  e.animations[0]?.finish();
  await Promise.resolve();
  expect(e.root.dataset.orbisPaletteMotion).toBeUndefined();
});

test('rapid colour choices cancel prior motion and keep the latest synchronous palette', async () => {
  const e = environment();
  e.run(() => e.properties.set('--desktop-accent', '#654321'), true);
  e.run(() => e.properties.set('--desktop-accent', '#abcdef'), true);
  expect(e.properties.get('--desktop-accent')).toBe('#abcdef');
  expect(e.animations).toHaveLength(2);
  expect(e.animations[0]?.cancelled).toBe(true);
  e.animations[0]?.finish();
  await Promise.resolve();
  expect(e.root.dataset.orbisPaletteMotion).toBe('true');
  e.animations[1]?.finish();
  await Promise.resolve();
  expect(e.root.dataset.orbisPaletteMotion).toBeUndefined();
});

test('applies the chosen palette without live colour animation support', () => {
  const e = environment({ supportsLiveColours: false });
  e.run(() => e.properties.set('--desktop-accent', '#abcdef'), true);
  expect(e.properties.get('--desktop-accent')).toBe('#abcdef');
  expect(e.snapshots()).toBe(0);
  expect(e.animations).toHaveLength(0);
  expect(e.root.dataset.orbisPaletteMotion).toBeUndefined();
});

test('unchanged choices do not restart palette motion', () => {
  const e = environment();
  e.run(() => e.properties.set('--desktop-accent', '#abcdef'), true, 'new-palette');
  for (let index = 0; index < 20; index++) e.run(() => e.properties.set('--desktop-accent', '#654321'), true, 'new-palette');
  expect(e.properties.get('--desktop-accent')).toBe('#abcdef');
  expect(e.animations).toHaveLength(1);
  expect(e.animations[0]?.cancelled).toBe(false);
});

test('preset changes blend whole frames without repeatedly repainting inherited colours', async () => {
  const e = environment({ modeFade: true });
  e.root.dataset.desktopMode = 'dark';
  e.root.dataset.desktopPreset = 'amber';
  for (const preset of ['ocean', 'blush', 'blush']) {
    e.run(
      () => {
        e.root.dataset.desktopPreset = preset;
      },
      true,
      preset,
      'dark',
      preset,
    );
  }
  await Promise.resolve();
  expect(e.root.dataset.desktopPreset).toBe('blush');
  expect(e.snapshots()).toBe(2);
  expect(e.animations).toHaveLength(0);
});

test('one crossfade covers status and home together, including duplicate preference renders', async () => {
  const e = environment({ modeFade: true });
  e.root.dataset.desktopMode = 'dark';
  const apply = () => {
    e.root.dataset.desktopMode = 'light';
    e.properties.set('--desktop-pane-surface', '#fff');
    e.properties.set('--desktop-home-surface', '#eee');
  };
  e.run(apply, true, 'light', 'light');
  e.run(apply, true, 'light', 'light');
  expect(e.snapshots()).toBe(1);
  expect(e.root.dataset.orbisModeFade).toBe('true');
  await Promise.resolve();
  expect(e.properties.get('--desktop-pane-surface')).toBe('#fff');
  expect(e.properties.get('--desktop-home-surface')).toBe('#eee');
  await Promise.resolve();
  expect(e.root.dataset.orbisModeFade).toBeUndefined();
});

test('an immediate reversal cannot apply an older mode after the new choice', async () => {
  const e = environment({ modeFade: true });
  e.root.dataset.desktopMode = 'dark';
  e.run(
    () => {
      e.root.dataset.desktopMode = 'light';
    },
    true,
    'light',
    'light',
  );
  e.run(
    () => {
      e.root.dataset.desktopMode = 'dark';
    },
    true,
    'dark',
    'dark',
  );
  await Promise.resolve();
  expect(e.root.dataset.desktopMode).toBe('dark');
  expect(e.root.dataset.orbisModeFade).toBeUndefined();
});

test('changing mode cancels live accent motion and falls back to a single paint if snapshots fail', () => {
  const e = environment();
  e.root.dataset.desktopMode = 'dark';
  e.run(() => e.properties.set('--desktop-accent', '#654321'), true, 'accent', 'dark');
  e.run(
    () => {
      e.root.dataset.desktopMode = 'light';
      e.properties.set('--desktop-pane-surface', '#fff');
      e.properties.set('--desktop-home-surface', '#eee');
    },
    true,
    'light',
    'light',
  );
  expect(e.animations).toHaveLength(1);
  expect(e.animations[0]?.cancelled).toBe(true);
  expect(e.root.dataset.orbisPaletteMotion).toBeUndefined();
  expect(e.properties.get('--desktop-pane-surface')).toBe('#fff');
  expect(e.properties.get('--desktop-home-surface')).toBe('#eee');
});

test('WebKit keeps live glass during preset and mode changes even when snapshots are available', () => {
  const e = environment({ modeFade: true, webkit: true });
  e.root.dataset.desktopMode = 'dark';
  e.root.dataset.desktopPreset = 'forest';
  e.run(
    () => {
      e.root.dataset.desktopPreset = 'stone';
      e.properties.set('--desktop-accent', '#abcdef');
    },
    true,
    'stone',
    'dark',
    'stone',
  );
  e.run(
    () => {
      e.root.dataset.desktopMode = 'light';
      e.properties.set('--desktop-accent', '#654321');
    },
    true,
    'stone-light',
    'light',
    'stone',
  );
  expect(e.snapshots()).toBe(0);
  expect(e.animations).toHaveLength(2);
  expect(e.animations[0]?.cancelled).toBe(true);
  expect(e.root.dataset.desktopMode).toBe('light');
});
