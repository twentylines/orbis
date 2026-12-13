import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = new Bun.Transpiler({ loader: 'ts' }).transformSync(
  readFileSync(new URL('./theme-motion.ts', import.meta.url), 'utf8')
    .replace(/^import .*;\n/, '')
    .replace(/^export /gm, ''),
);
function environment({ reduced = false, supportsLiveColours = true } = {}) {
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
      startViewTransition() {
        snapshots++;
        throw new Error('Palette changes should keep the live glass');
      },
    },
    CSS: supportsLiveColours ? { registerProperty() {} } : undefined,
    prefersReducedMotion: () => reduced,
    getComputedStyle: () => ({ getPropertyValue: (name: string) => properties.get(name) ?? '' }),
    transitionAppearance: undefined as unknown as (apply: () => void, animate: boolean, identity?: string) => void,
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
