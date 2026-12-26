import { expect, test } from 'bun:test';
import { waitForWorkspaceReady } from './workspace-ready';

function harness(guest = false) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  const originalHeight = Object.getOwnPropertyDescriptor(globalThis, 'innerHeight');
  let changed = () => {};
  let releaseFonts = () => {};
  const state = { away: false, dataReady: false, childPending: false, images: [] as HTMLImageElement[], ready: 0, slow: 0 };
  const home = {
    getAttribute: () => String(state.dataReady),
    querySelector: () => (state.childPending ? {} : null),
    querySelectorAll: () => state.images,
  };
  const ownerDocument = Object.assign(new EventTarget(), {
    body: {},
    querySelector: (selector: string) => (selector === '.desktop' ? replacement : home),
    fonts: {
      ready: new Promise<void>((resolve) => {
        releaseFonts = resolve;
      }),
    },
  });
  const surface = Object.assign(new EventTarget(), {
    isConnected: true,
    classList: { contains: () => guest },
    querySelector: (selector: string) => {
      if (state.away) return selector === '.desktop-view-app' ? {} : null;
      if (selector === '.desktop-view-app') return null;
      return selector === '.workspace' ? home : guest ? null : {};
    },
    ownerDocument,
  });
  let replacement: object | null = null;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
  Object.defineProperty(globalThis, 'innerHeight', { configurable: true, value: 800 });
  Object.defineProperty(globalThis, 'MutationObserver', {
    configurable: true,
    value: class {
      constructor(callback: () => void) {
        changed = callback;
      }
      observe() {}
      disconnect() {}
    },
  });
  return {
    state,
    changed: () => changed(),
    imageError: () => ownerDocument.dispatchEvent(new Event('error')),
    detach: () => {
      surface.isConnected = false;
      changed();
    },
    replace: () => {
      replacement = { ...surface, isConnected: true };
      changed();
    },
    releaseFonts: () => releaseFonts(),
    start: (timeout = 1000, visualBudget = 1000) =>
      waitForWorkspaceReady(
        surface as unknown as HTMLElement,
        () => state.ready++,
        () => state.slow++,
        timeout,
        visualBudget,
      ),
    restore: () => {
      for (const [name, descriptor] of [
        ['window', originalWindow],
        ['MutationObserver', originalObserver],
        ['innerHeight', originalHeight],
      ] as const)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    },
  };
}

test('an address that leads from Home to another page reveals that page', () => {
  const view = harness();
  try {
    view.start();
    expect(view.state.ready).toBe(0);
    view.state.away = true;
    view.changed();
    expect(view.state.ready).toBe(1);
  } finally {
    view.restore();
  }
});

test('a route replacement waits for the new desktop even if the detached Home becomes ready', async () => {
  const h = harness();
  const stop = h.start();
  try {
    h.detach();
    h.state.dataReady = true;
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(0);
    h.replace();
    expect(h.state.ready).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});

test('Home stays covered until both its widgets and its fonts have settled', async () => {
  const h = harness();
  const stop = h.start();
  try {
    h.state.dataReady = true;
    h.state.childPending = true;
    h.changed();
    expect(h.state.ready).toBe(0);
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(0);
    h.state.childPending = false;
    h.changed();
    expect(h.state.ready).toBe(1);
    h.changed();
    expect(h.state.ready).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});

test('Guest suspense remains covered until shared content, fonts and visible images are ready', async () => {
  const h = harness(true);
  const stop = h.start();
  try {
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(0);
    h.state.dataReady = true;
    h.state.childPending = true;
    h.changed();
    expect(h.state.ready).toBe(0);
    h.state.childPending = false;
    h.changed();
    expect(h.state.ready).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});

test('a Guest load can recover after showing the slow notice', async () => {
  const h = harness(true);
  const stop = h.start(10);
  try {
    h.releaseFonts();
    await Bun.sleep(25);
    expect(h.state).toMatchObject({ ready: 0, slow: 1 });
    h.state.dataReady = true;
    h.changed();
    expect(h.state.ready).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});

test('visible app images must finish decoding before Home is revealed', async () => {
  const h = harness();
  let releaseImage = () => {};
  h.state.images = [
    {
      loading: 'eager',
      complete: true,
      naturalWidth: 48,
      src: '/icon.png',
      getBoundingClientRect: () => ({ top: 100, bottom: 148 }),
      decode: () =>
        new Promise<void>((resolve) => {
          releaseImage = resolve;
        }),
    } as unknown as HTMLImageElement,
  ];
  const stop = h.start();
  try {
    h.state.dataReady = true;
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(0);
    releaseImage();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});

test('ready Home decodes app images while fonts load and still waits for both', async () => {
  const h = harness();
  let decodes = 0;
  let releaseImage = () => {};
  h.state.dataReady = true;
  h.state.images = [
    {
      loading: 'eager',
      complete: true,
      naturalWidth: 48,
      src: '/icon.png',
      decode: () => {
        decodes++;
        return new Promise<void>((resolve) => {
          releaseImage = resolve;
        });
      },
    } as unknown as HTMLImageElement,
  ];
  const stop = h.start();
  try {
    expect(decodes).toBe(1);
    expect(h.state.ready).toBe(0);
    releaseImage();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(0);
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(1);
    expect(decodes).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});

test('a stalled visible supplemental image does not block Home readiness', async () => {
  const h = harness();
  h.state.images = [
    {
      dataset: { startupOptional: 'true' },
      loading: 'lazy',
      complete: false,
      src: '/attention-icon.png',
      getBoundingClientRect: () => ({ top: 100, bottom: 148 }),
    } as unknown as HTMLImageElement,
  ];
  const stop = h.start();
  try {
    h.state.dataReady = true;
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state).toMatchObject({ ready: 1, slow: 0 });
  } finally {
    stop();
    h.restore();
  }
});

test('a stalled Home reports a retry state instead of claiming readiness', async () => {
  const h = harness();
  const stop = h.start(10);
  try {
    h.releaseFonts();
    await Bun.sleep(25);
    expect(h.state).toMatchObject({ ready: 0, slow: 1 });
  } finally {
    stop();
    h.restore();
  }
});

test('essential data can reveal Home after the visual budget even with a stalled icon and font', async () => {
  const h = harness();
  h.state.dataReady = true;
  h.state.images = [{ src: '/slow.png', loading: 'eager', complete: false } as HTMLImageElement];
  const stop = h.start(10, 15);
  try {
    expect(h.state.ready).toBe(0);
    await Bun.sleep(30);
    expect(h.state).toMatchObject({ ready: 1, slow: 0 });
    h.releaseFonts();
    h.changed();
    expect(h.state.ready).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});

test('cancelling a transition prevents a late font or data completion from revealing Home', async () => {
  const h = harness();
  const stop = h.start();
  try {
    stop();
    h.state.dataReady = true;
    h.releaseFonts();
    h.changed();
    await Bun.sleep(0);
    expect(h.state).toMatchObject({ ready: 0, slow: 0 });
  } finally {
    stop();
    h.restore();
  }
});

test('offscreen app icons do not hold a usable workspace behind the loader', async () => {
  const h = harness();
  h.state.images = Array.from(
    { length: 100 },
    (_, index) =>
      ({
        loading: 'lazy',
        complete: false,
        src: `/icon-${index}.png`,
        getBoundingClientRect: () => ({ top: 900 + index * 80, bottom: 960 + index * 80 }),
      }) as unknown as HTMLImageElement,
  );
  const stop = h.start();
  try {
    h.state.dataReady = true;
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state).toMatchObject({ ready: 1, slow: 0 });
  } finally {
    stop();
    h.restore();
  }
});

test('prioritises visible lazy icons before widgets are ready and leaves offscreen icons lazy', async () => {
  const h = harness();
  const visible = { loading: 'lazy', complete: false, src: '/visible.png', getBoundingClientRect: () => ({ top: 120, bottom: 168 }) };
  const offscreen = { ...visible, src: '/offscreen.png', getBoundingClientRect: () => ({ top: 850, bottom: 898 }) };
  h.state.images = [visible, offscreen] as HTMLImageElement[];
  const stop = h.start();
  try {
    expect(visible.loading).toBe('eager');
    expect(offscreen.loading).toBe('lazy');
    h.releaseFonts();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(0);
  } finally {
    stop();
    h.restore();
  }
});

test('a failed primary logo gives its fallback time to replace it before reveal', async () => {
  const h = harness();
  h.state.dataReady = true;
  const logo = { loading: 'eager', complete: false, naturalWidth: 0, src: '/primary.png', decode: () => Promise.resolve() };
  h.state.images = [logo] as HTMLImageElement[];
  const stop = h.start();
  try {
    h.releaseFonts();
    await Bun.sleep(0);
    logo.complete = true;
    h.imageError();
    expect(h.state.ready).toBe(0);
    logo.src = '/fallback.png';
    logo.complete = false;
    await Bun.sleep(5);
    expect(h.state.ready).toBe(0);
    logo.complete = true;
    logo.naturalWidth = 48;
    h.changed();
    await Bun.sleep(0);
    expect(h.state.ready).toBe(1);
  } finally {
    stop();
    h.restore();
  }
});
