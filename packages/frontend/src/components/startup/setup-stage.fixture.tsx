import { expect, mock } from 'bun:test';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

const events = new EventTarget();
const doc = {
  nodeType: 9,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  activeElement: null,
  body: { nodeName: 'BODY' },
  defaultView: {} as object,
  querySelector: () => null,
  documentElement: { dataset: {} },
};
const win = {
  HTMLIFrameElement: class {},
  HTMLElement: class {},
  document: doc,
  setTimeout,
  clearTimeout,
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
  dispatchEvent: events.dispatchEvent.bind(events),
};
doc.defaultView = win;
Object.assign(globalThis, { window: win, document: doc, IS_REACT_ACT_ENVIRONMENT: true });
const storage = new Map([['orbis-session-exit', String(Date.now())]]);
Object.assign(globalThis, {
  sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, removeItem: (key: string) => storage.delete(key) },
});
let mounts = 0;
let unmounts = 0;
let current: { setupSpace?: boolean; label?: string; landing?: boolean; completing?: boolean } | null = null;
const handoffs: Array<{ setupSpace?: boolean; landing?: boolean; completing?: boolean }> = [];
mock.module('@/desktop/motion-setting', () => ({ prefersReducedMotion: () => true }));
mock.module('@/modules/theme-packs/use-theme-apply-startup', () => ({
  useThemeApplyStartup: () => ({ active: false, pending: false, complete: () => undefined }),
}));
mock.module('./operation-startup', () => ({ useOperationStartup: () => ({ operation: null, complete: () => undefined }) }));
mock.module('./startup-surface', () => ({
  StartupSurface: (props: { setupSpace?: boolean; label?: string; landing?: boolean; completing?: boolean }) => {
    useLayoutEffect(() => {
      mounts++;
      return () => {
        unmounts++;
      };
    }, []);
    useLayoutEffect(() => {
      current = props;
      if (props.landing) handoffs.push(props);
      return () => {
        current = null;
      };
    }, [props]);
    return null;
  },
}));
const { StartupBoundary, useStartupReady, useStartupSession } = await import('./startup-boundary');
let session!: ReturnType<typeof useStartupSession>;
function Probe({ ready }: { ready: boolean }) {
  useStartupReady(ready);
  session = useStartupSession();
  return null;
}
const container = {
  nodeType: 1,
  nodeName: 'DIV',
  tagName: 'DIV',
  ownerDocument: doc,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  textContent: '',
  appendChild: () => undefined,
  removeChild: () => undefined,
};
const root = createRoot(container as unknown as HTMLElement);
const flush = async (action: () => void) =>
  act(async () => {
    action();
    await Bun.sleep(5);
  });
try {
  const renderReady = (ready: boolean) =>
    root.render(
      <StartupBoundary>
        <Probe ready={ready} />
      </StartupBoundary>,
    );
  await flush(() => renderReady(true));
  for (let i = 0; i < 5; i++) await flush(() => undefined);
  expect(storage.has('orbis-session-exit')).toBe(false);
  const before = mounts;
  await flush(() => session.begin('preparing-orbis', true, 'Saving preferences'));
  expect(current).toMatchObject({ setupSpace: true, label: 'Saving preferences' });
  expect(mounts).toBe(before + 1);
  const openedUnmounts = unmounts;
  for (const label of ['Starting Time Machine capture', 'Preparing Orbis']) {
    await flush(() => session.setSetupStage(label));
    expect(current).toMatchObject({ setupSpace: true, label });
    expect(mounts).toBe(before + 1);
    expect(unmounts).toBe(openedUnmounts);
  }
  let finished = false;
  await flush(() => {
    void session.finish().then(() => {
      finished = true;
    });
  });
  for (let i = 0; i < 5; i++) await flush(() => undefined);
  expect(finished).toBe(true);
  expect(handoffs.length).toBeGreaterThan(0);
  expect(handoffs.every((item) => item.setupSpace === true)).toBe(true);
  expect(mounts).toBe(before + 1);
  expect(current).toBeNull();
  const beforeRegistration = mounts;
  await flush(() => session.begin('creating-account'));
  expect(current).toMatchObject({ setupSpace: true, textOnly: true, label: 'Starting Orbis' });
  await flush(() => renderReady(false));
  await flush(() => void session.finish());
  expect(current).toMatchObject({ label: 'Starting Orbis' });
  await act(async () => {
    await Bun.sleep(550);
  });
  expect(current).toMatchObject({ setupSpace: true, textOnly: true, label: 'Preparing setup' });
  expect(mounts).toBe(beforeRegistration + 1);
  await flush(() => renderReady(true));
  for (let i = 0; i < 5; i++) await flush(() => undefined);
  expect(current).toBeNull();
  process.stdout.write(JSON.stringify({ singleMountedCover: true, spaceThroughout: true, compositor: false }));
} finally {
  await flush(() => root.unmount());
}
