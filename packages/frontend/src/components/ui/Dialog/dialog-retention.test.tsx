import { expect, test } from 'bun:test';
import { useContext } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { placeAnchoredConfirmation } from './anchor-position';
import { Dialog, DialogOpenContext, observeDialogSize, retainDialogChildren, updateDialogOpen } from './Dialog';
function OpenProbe() {
  return <output data-open={useContext(DialogOpenContext)} />;
}
test('shared Dialog preserves controlled open and uncontrolled defaultOpen semantics', () => {
  expect(
    renderToStaticMarkup(
      <Dialog defaultOpen>
        <OpenProbe />
      </Dialog>,
    ),
  ).toContain('data-open="true"');
  expect(
    renderToStaticMarkup(
      <Dialog>
        <OpenProbe />
      </Dialog>,
    ),
  ).toContain('data-open="false"');
  expect(
    renderToStaticMarkup(
      <Dialog open={false} defaultOpen>
        <OpenProbe />
      </Dialog>,
    ),
  ).toContain('data-open="false"');
  expect(
    renderToStaticMarkup(
      <Dialog open>
        <OpenProbe />
      </Dialog>,
    ),
  ).toContain('data-open="true"');
});
test('the real Root change handler calls onOpenChange exactly once and only owns uncontrolled state', () => {
  for (const controlled of [false, true]) {
    const state: boolean[] = [];
    const changes: boolean[] = [];
    updateDialogOpen(
      controlled,
      false,
      (value) => state.push(value),
      (value) => changes.push(value),
    );
    expect(state).toEqual(controlled ? [] : [false]);
    expect(changes).toEqual([false]);
  }
});
test('Presence-scoped retention keeps the entire last open tree through parent reset and replaces it on reopen', () => {
  const snapshot: { current: React.ReactNode } = { current: null };
  const populated = (
    <>
      <header>Create backup</header>
      <form>
        <input name="passphrase" />
        <button type="button">Continue</button>
      </form>
      <button type="button">Close</button>
    </>
  );
  const cleared = <header>Backup &amp; recovery</header>;
  expect(retainDialogChildren(snapshot, true, populated)).toBe(populated);
  expect(retainDialogChildren(snapshot, false, cleared)).toBe(populated);
  expect(renderToStaticMarkup(retainDialogChildren(snapshot, false, null))).toContain('Create backup');
  const reopened = <header>Another task</header>;
  expect(retainDialogChildren(snapshot, true, reopened)).toBe(reopened);
  expect(retainDialogChildren({ current: null }, false, cleared)).toBeNull();
});

test('live dialog text does not interrupt resizing and later size changes still animate', () => {
  const descriptors = new Map(
    ['getComputedStyle', 'ResizeObserver', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'document', 'window'].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  let height = 100;
  let reads = 0;
  let disconnected = false;
  let resized = () => {};
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const paint = () => {
    const queued = [...frames.values()];
    frames.clear();
    for (const callback of queued) callback(0);
  };
  const mutations: (() => void)[] = [];
  const motions: { frames: Keyframe[]; timing: KeyframeAnimationOptions; playState: string; cancelled: boolean; cancel: () => void }[] = [];
  const content = {
    dataset: { state: 'open' },
    animate(frames: Keyframe[], timing: KeyframeAnimationOptions) {
      const motion = {
        frames,
        timing,
        playState: 'running',
        cancelled: false,
        cancel() {
          this.cancelled = true;
          this.playState = 'idle';
        },
      };
      motions.push(motion);
      return motion;
    },
  };
  try {
    Object.assign(globalThis, {
      getComputedStyle: () => {
        reads++;
        return { height: `${height}px` };
      },
      document: { documentElement: { dataset: {} } },
      window: { matchMedia: () => ({ matches: false }) },
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.set(++frameId, callback);
        return frameId;
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
      ResizeObserver: class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe() {}
        disconnect() {
          disconnected = true;
        }
      },
      MutationObserver: class {
        constructor(callback: () => void) {
          mutations.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    });
    const dispose = observeDialogSize({ parentElement: content } as unknown as HTMLElement);
    height = 200;
    resized();
    resized();
    expect(motions).toHaveLength(0);
    expect(frames.size).toBe(1);
    paint();
    expect(motions).toHaveLength(1);
    const initialReads = reads;
    for (let update = 0; update < 26; update++) {
      for (const changed of mutations) changed();
      resized();
    }
    expect(motions).toHaveLength(1);
    expect(motions[0]?.cancelled).toBe(false);
    expect(reads).toBe(initialReads);

    height = 300;
    resized();
    expect(motions).toHaveLength(1);
    const first = motions[0];
    if (!first) throw new Error('Dialog did not start resizing');
    first.playState = 'finished';
    resized();
    paint();
    expect(motions).toHaveLength(2);
    expect(motions[1]?.frames).toEqual([{ height: '200px' }, { height: '300px' }]);
    expect(motions[1]?.timing).toEqual({ duration: 180, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' });
    if (motions[1]) motions[1].playState = 'finished';
    resized();
    expect(frames.size).toBe(1);
    dispose?.();
    expect(frames.size).toBe(0);
    expect(disconnected).toBe(true);
    expect(motions[1]?.cancelled).toBe(true);
  } finally {
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('an expanded review grows upward from the button bottom as inspection details arrive', () => {
  const button = { left: 220, top: 500, right: 340, bottom: 544 };
  const viewport = { left: 0, top: 64, right: 1440, bottom: 800 };
  const checking = { width: 448, height: 180 };
  const ready = { ...checking, height: 440 };

  expect(placeAnchoredConfirmation(button, checking, viewport).side).toBe('bottom');
  for (const content of [checking, ready]) {
    const placed = placeAnchoredConfirmation(button, content, viewport, undefined, true);
    expect(placed.side).toBe('top');
    expect(placed.top + Math.min(content.height, placed.maxHeight)).toBe(button.bottom);
    expect(placed.left + placed.width / 2).toBe((button.left + button.right) / 2);
  }
  const nearTop = { left: 6, top: 70, right: 112, bottom: 114 };
  const cramped = placeAnchoredConfirmation(nearTop, ready, viewport, undefined, true);
  expect(cramped.top).toBe(viewport.top + 8);
  expect(cramped.side).toBe('bottom');
  expect(cramped.maxHeight).toBeGreaterThanOrEqual(ready.height);
  expect(cramped.top + cramped.maxHeight).toBe(viewport.bottom - 8);
  expect(cramped.left).toBe(viewport.left + 8);
});

test('download confirmations keep the choice row at the trigger when details flip above it', () => {
  const viewport = { left: 0, top: 0, right: 720, bottom: 800 };
  const content = { width: 300, height: 180 };
  const choices = { x: 236, y: 36 };
  for (const y of [85, 480, 755]) {
    const button = { left: 540, top: y - 22, right: 584, bottom: y + 22 };
    const placed = placeAnchoredConfirmation(button, content, viewport, undefined, true, choices);
    expect(placed.side).toBe(y === 755 ? 'top' : 'bottom');
    expect(placed.top + (placed.side === 'top' ? content.height - choices.y : choices.y)).toBe(y);
    expect(placed.left + choices.x).toBe(562);
  }
  const corner = { left: 675, top: 756, right: 719, bottom: 800 };
  const clamped = placeAnchoredConfirmation(corner, content, viewport, undefined, true, choices);
  expect(clamped.left + content.width).toBe(viewport.right - 8);
  expect(clamped.top + content.height).toBe(viewport.bottom - 8);
});

test('Store confirmation keeps its opening edge as the form replaces the loading state', () => {
  const button = { left: 350, right: 450, top: 480, bottom: 520 };
  const bounds = { left: 0, right: 800, top: 0, bottom: 800 };
  const choices = { x: 260, y: 40 };
  const first = placeAnchoredConfirmation(button, { width: 320, height: 420 }, bounds, undefined, true, choices);
  expect(first.side).toBe('top');
  for (const height of [140, 320, 220, 450]) {
    const next = placeAnchoredConfirmation(button, { width: 320, height }, bounds, undefined, true, choices, first.side);
    expect(next.side).toBe(first.side);
    expect(next.top + height).toBe(first.top + 420);
  }
});
