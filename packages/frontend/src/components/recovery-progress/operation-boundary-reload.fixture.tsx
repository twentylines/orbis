import { expect, mock } from 'bun:test';
import { act, createContext, useEffect, type PropsWithChildren, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';

const values = new Map<string, string>();
const storage = {
  getItem: (name: string) => values.get(name) ?? null,
  setItem: (name: string, value: string) => {
    values.set(name, value);
  },
  removeItem: (name: string) => {
    values.delete(name);
  },
};
const doc = {
  nodeType: 9,
  visibilityState: 'visible',
  activeElement: null,
  body: { nodeName: 'BODY' },
  defaultView: {} as object,
  addEventListener() {
    return undefined;
  },
  removeEventListener() {
    return undefined;
  },
  documentElement: { dataset: {}, getAttribute: () => null },
  querySelector: (): object | null => null,
};
let refocus: (() => void) | undefined;
const win = {
  document: doc,
  HTMLIFrameElement: class {},
  HTMLElement: class {},
  addEventListener(name: string, listener: () => void) {
    if (name === 'focus') refocus = listener;
    return undefined;
  },
  removeEventListener() {
    return undefined;
  },
  setTimeout,
  clearTimeout,
  location: {
    replace: (address: string) => {
      left = { address, mounts };
    },
  },
};
let left: { address: string; mounts: number } | undefined;
doc.defaultView = win;
Object.assign(globalThis, { window: win, document: doc, sessionStorage: storage, IS_REACT_ACT_ENVIRONMENT: true });

let childRenders = 0;
let mounts = 0;
const scenes: Array<{
  open: boolean;
  title: string;
  status?: string;
  detail?: string;
  variant: string;
  progress?: number;
  actions?: ReactElement<{ onClick: () => void }>;
}> = [];
mock.module('react-router', () => ({
  useLocation: () => ({ pathname: '/dashboard' }),
  useNavigate: () => () => undefined,
  useRevalidator: () => ({
    revalidate() {
      return undefined;
    },
  }),
}));
mock.module('@/desktop/window-visibility', () => ({ useWindowVisible: () => true, WindowVisibilityContext: createContext(true) }));
mock.module('@/components/recovery-progress/use-operation-departure', () => ({ useOperationDeparture: () => ({ departing: false }) }));
let loaderMounts = 0;
mock.module('@/components/startup/startup-boundary', () => ({
  StartupBoundary: ({ children }: PropsWithChildren) => {
    useEffect(() => {
      loaderMounts++;
    }, []);
    return children;
  },
}));
mock.module('@/components/startup/startup-surface', () => ({
  StartupSurface: () => null,
}));
mock.module('@/components/recovery-progress/recovery-scene', () => ({
  RecoveryScene: (value: (typeof scenes)[number]) => {
    scenes.push(value);
    return null;
  },
}));
mock.module('@/components/ui/Dialog/Dialog', () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));
mock.module('@/components/ui/Input', () => ({ Input: () => null }));
mock.module('@/components/ui/Button', () => ({ Button: () => null }));
const account = { id: 1, username: 'first', operator: true, hasSeenWelcome: true, locale: 'en', totpEnabled: false };
let session: object | null = { isLoggedIn: true };
let signedIn = account;
let stalled = false;
mock.module('@/api-client', () => ({
  userContext: async ({ signal }: { signal?: AbortSignal } = {}) => {
    if (stalled) await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
    return { data: session ?? undefined };
  },
  appContext: async () => ({ data: { user: signedIn } }),
}));
mock.module('@/modules/system-reset/system-reset', () => ({ SystemResetWizard: () => null }));
mock.module('@/modules/system-backups/backup-api', () => ({
  backupRequest: () => {
    throw new Error('Unexpected restore action');
  },
}));
const { OperationBoundary } = await import('./operation-boundary');
const { openWorkspace } = await import('@/lib/workspace-account');
const { operationContinuityStorageName } = await import('./operation-continuity');
const { duringCoreUpdateRequest, forgetSubmittedCoreUpdate, forgetAcceptedCoreUpdate, publishAcceptedCoreUpdate, readSubmittedCoreUpdate } =
  await import('@/desktop/core-update-request');
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
let liveProgress = false;
const cachedDownload = {
  schema: 'orbis.download-progress.v1',
  phase: 'complete',
  currentBytes: 0,
  totalKnown: true,
  totalBytes: 0,
  alreadyCached: true,
  layersComplete: 0,
  layersTotal: 0,
  updatedAt: 1700000000,
};
// What guard.rs answers to a page that has not been unlocked.
const feed = (job: object | null) => Response.json({ available: true, coreState: 'exited', coreHealth: 'unknown', suspended: false, job });
let cached = false;
let progressId = id;
let progressState = 'running';
Object.assign(globalThis, {
  fetch: (path: string) =>
    liveProgress && path === '/recovery/api/status'
      ? Promise.resolve(
          feed({
            id: progressId,
            targetTag: 'v0.9.2',
            state: progressState,
            phase: cached ? 'downloading' : 'starting',
            download: cached ? cachedDownload : null,
          }),
        )
      : liveProgress && ['complete', 'failed'].includes(progressState)
        ? Promise.resolve(new Response(null, { status: 503 }))
        : new Promise(() => undefined),
});
const container = () => ({
  nodeType: 1,
  nodeName: 'DIV',
  tagName: 'DIV',
  ownerDocument: doc,
  textContent: '',
  addEventListener() {
    return undefined;
  },
  removeEventListener() {
    return undefined;
  },
  appendChild() {
    return undefined;
  },
  removeChild() {
    return undefined;
  },
});
function Child() {
  childRenders++;
  return null;
}
// A tab that is already using a healthy, idle dashboard.
const quiet = globalThis.fetch;
const { loadOperationStatus } = await import('./operation-status');
let shared: object | number = { state: 'idle' };
let hostJob: object | null = null;
let feedJob: object | null = null;
let hostStatus = 200;
Object.assign(globalThis, {
  fetch: async (path: string) => {
    if (path.startsWith('/api/system/operation-status'))
      return typeof shared === 'number' ? new Response(null, { status: shared }) : Response.json(shared);
    if (path === '/api/system/build') return Response.json({ version: 'v0.9.1' });
    if (path === '/api/health') return Response.json({ status: 'ok', details: { queue: { status: 'up' } } });
    if (path === '/api/host-updates/status') return Response.json({ available: true, job: hostJob }, { status: hostStatus });
    if (path === '/recovery/api/status') return feed(feedJob);
    return new Response(null, { status: 503 });
  },
});
function Draft() {
  useEffect(() => {
    const close = openWorkspace(account);
    mounts++;
    return () => {
      close();
      mounts--;
    };
  }, []);
  return null;
}
async function dashboard() {
  values.clear();
  await loadOperationStatus(true);
  const tab = createRoot(container() as unknown as HTMLElement);
  await act(async () =>
    tab.render(
      <OperationBoundary>
        <Draft />
      </OperationBoundary>,
    ),
  );
  expect(mounts).toBe(1);
  scenes.length = 0;
  return tab;
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
const poll = async () => {
  await act(async () => refocus?.());
  await settle();
};
{
  const tab = await dashboard();
  shared = 503;
  await poll();
  await poll();
  expect(scenes.at(-1)).toMatchObject({ open: true, title: 'Reconnecting to Orbis', detail: 'Orbis will continue where you left off.' });
  expect(mounts).toBe(1);
  // An answer alone is not enough while the session cannot be confirmed.
  shared = { state: 'idle' };
  session = null;
  await poll();
  expect(scenes.at(-1)?.open).toBe(true);
  session = { isLoggedIn: true };
  await poll();
  expect(scenes.at(-1)?.open).toBe(false);
  expect(mounts).toBe(1);
  // An update that began elsewhere is a reason to leave.
  shared = 503;
  feedJob = { id, targetTag: 'v0.9.2', state: 'running', phase: 'stopping' };
  await poll();
  expect(scenes.at(-1)).toMatchObject({ open: true, title: 'Orbis 0.9.2', status: 'Installing Orbis' });
  expect(mounts).toBe(0);
  await act(async () => tab.unmount());
  shared = { state: 'idle' };
  feedJob = null;
}
// A page that opens while the server is still starting keeps the first screen of a theme until there is something to show.
{
  const { settleFirstScreen } = await import('@/modules/themes/first-screen/first-screen');
  let isUp = true;
  const none = doc.querySelector;
  const screen = {
    remove: () => {
      isUp = false;
    },
    querySelectorAll: () => [],
  };
  doc.querySelector = () => (isUp ? screen : null);
  values.clear();
  shared = 503;
  await loadOperationStatus(true);
  scenes.length = 0;
  const tab = createRoot(container() as unknown as HTMLElement);
  await act(async () =>
    tab.render(
      <OperationBoundary>
        <Draft />
      </OperationBoundary>,
    ),
  );
  settleFirstScreen();
  await settle();
  expect(scenes.at(-1)?.open).toBe(true);
  expect(isUp).toBe(true);
  shared = { state: 'idle' };
  await poll();
  expect(scenes.at(-1)?.open).toBe(false);
  expect(isUp).toBe(false);
  await act(async () => tab.unmount());
  doc.querySelector = none;
}
// A session check that never answers is given up and tried again without anyone touching the tab.
{
  const { timeout } = AbortSignal;
  AbortSignal.timeout = (delay) => timeout.call(AbortSignal, Math.min(delay, 100));
  const tab = await dashboard();
  shared = 503;
  await poll();
  stalled = true;
  shared = { state: 'idle' };
  await poll();
  expect(scenes.at(-1)?.open).toBe(true);
  stalled = false;
  await act(async () => new Promise((resolve) => setTimeout(resolve, 1700)));
  expect(scenes.at(-1)?.open).toBe(false);
  expect(mounts).toBe(1);
  // A proxy without a dashboard behind it answers 404. That proves nothing about the session.
  shared = 503;
  await poll();
  shared = 404;
  session = null;
  await poll();
  shared = 503;
  await poll();
  expect(scenes.at(-1)?.open).toBe(true);
  expect(mounts).toBe(1);
  session = { isLoggedIn: true };
  shared = { state: 'idle' };
  await poll();
  expect(scenes.at(-1)?.open).toBe(false);
  await act(async () => tab.unmount());
  AbortSignal.timeout = timeout;
}
// What was open belongs to its account, also in a browser that stores nothing.
for (const kind of ['another account', 'signed out', 'fewer rights'] as const) {
  const tab = await dashboard();
  shared = 503;
  await poll();
  expect(mounts).toBe(1);
  if (kind === 'signed out') session = { isLoggedIn: false };
  else signedIn = kind === 'another account' ? { ...account, id: 2, username: 'second' } : { ...account, operator: false };
  shared = { state: 'idle' };
  await poll();
  expect(left).toEqual({ address: '/', mounts: 0 });
  expect(scenes.at(-1)?.open).toBe(true);
  await act(async () => tab.unmount());
  left = undefined;
  signedIn = account;
  session = { isLoggedIn: true };
}
// A short silence belongs to every update. Only a long one is worth a way out.
{
  const patience = window.setTimeout;
  Object.assign(window, { setTimeout: (run: () => void, time?: number) => patience(run, time === 20_000 ? 100 : time) });
  const tab = await dashboard();
  shared = 503;
  await poll();
  expect(scenes.at(-1)).toMatchObject({ open: true, title: 'Reconnecting to Orbis' });
  expect(scenes.at(-1)?.actions).toBeFalsy();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 150)));
  expect(scenes.at(-1)).toMatchObject({ open: true, detail: 'This is taking longer than usual.' });
  expect(scenes.at(-1)?.actions).toBeTruthy();
  shared = { state: 'idle' };
  await poll();
  expect(scenes.at(-1)?.open).toBe(false);
  await act(async () => tab.unmount());
  Object.assign(window, { setTimeout: patience });
}
// A request that never arrived must not hold the tab forever, and is never sent again.
{
  const tab = await dashboard();
  const lose = (error: Error) =>
    act(async () => {
      await duringCoreUpdateRequest(
        async (submit) => {
          submit(id);
          throw error;
        },
        { targetTag: 'v0.9.2' },
      ).catch(() => undefined);
    });
  await lose(new Error('The connection closed'));
  await settle();
  expect(scenes.at(-1)).toMatchObject({ open: true, detail: 'Checking update status.' });
  const realNow = Date.now;
  Date.now = () => realNow() + 136_000;
  // Whoever is no longer signed in continues at the login page.
  left = undefined;
  hostStatus = 401;
  await poll();
  expect(left).toMatchObject({ address: '/login' });
  hostStatus = 200;
  hostJob = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', targetTag: 'v0.9.1', state: 'complete', phase: 'complete' };
  await poll();
  expect(scenes.at(-1)).toMatchObject({
    open: true,
    status: 'Update couldn’t start',
    detail: 'Orbis never received it. Check Updates and try again.',
  });
  // It did arrive after all.
  hostJob = { id, targetTag: 'v0.9.2', state: 'running', phase: 'starting' };
  await poll();
  expect(scenes.at(-1)).toMatchObject({ open: true, status: 'Starting Orbis' });
  Date.now = realNow;
  await act(async () => tab.unmount());
  hostJob = null;
  forgetSubmittedCoreUpdate(id);
  const again = await dashboard();
  await lose(new Error('The connection closed'));
  Date.now = () => realNow() + 136_000;
  await poll();
  await act(async () => scenes.at(-1)?.actions?.props.onClick());
  expect(scenes.at(-1)?.open).toBe(false);
  expect(readSubmittedCoreUpdate()).toBeNull();
  Date.now = realNow;
  await lose(Object.assign(new Error('There is not enough free space.'), { status: 400 }));
  expect(scenes.at(-1)).toMatchObject({ open: true, status: 'Update couldn’t start', detail: 'There is not enough free space.' });
  await act(async () => scenes.at(-1)?.actions?.props.onClick());
  expect(scenes.at(-1)?.open).toBe(false);
  await act(async () => again.unmount());
}
globalThis.fetch = quiet;
loaderMounts = 0;
values.clear();
scenes.length = 0;
// Once the new dashboard has verified its boot, a later Host outage
// must not resurrect the previous install or keep polling its progress.
{
  const previousFetch = globalThis.fetch;
  const targetTag = 'v0.9.2';
  let hostReads = 0;
  let queueUp = false;
  const marker = { version: 1, jobId: id, operation: 'update', savedAt: Date.now(), phase: 'booting', targetTag, corePhase: 'ready' };
  storage.setItem(operationContinuityStorageName, JSON.stringify(marker));
  Object.assign(globalThis, {
    fetch: async (path: string) => {
      if (path.startsWith('/api/system/operation-status')) return Response.json({ state: 'idle' });
      if (path === '/api/system/build') return Response.json({ version: targetTag });
      if (path === '/api/health') return Response.json({ status: 'ok', details: { queue: { status: queueUp ? 'up' : 'down' } } });
      if (path !== '/api/host-updates/status' || ++hostReads > 2) return new Response(null, { status: 503 });
      return Response.json({
        available: true,
        enrolled: true,
        imageMatches: true,
        coreState: 'running',
        coreHealth: 'healthy',
        currentTag: targetTag,
        job: { id, targetTag, state: 'complete', phase: null },
      });
    },
  });
  const boot = createRoot(container() as unknown as HTMLElement);
  await act(async () => {
    boot.render(
      <OperationBoundary>
        <Child />
      </OperationBoundary>,
    );
  });
  // Completed install and matching build are insufficient until Orbis can accept work.
  expect(childRenders).toBe(0);
  expect(storage.getItem(operationContinuityStorageName)).not.toBeNull();
  expect(loaderMounts).toBe(1);
  expect(scenes.some((scene) => scene.open)).toBe(false);
  queueUp = true;
  await act(async () => refocus?.());
  expect(childRenders).toBeGreaterThan(0);
  expect(refocus).toBeDefined();
  await act(async () => refocus?.());
  expect(hostReads).toBe(2);
  expect(loaderMounts).toBe(1);
  expect(scenes.some((scene) => scene.open)).toBe(false);
  expect(scenes.at(-1)?.open).toBe(false);
  expect(storage.getItem(operationContinuityStorageName)).toBeNull();
  await act(async () => boot.unmount());
  // A fresh tab has no stored operation to disambiguate a restore from an interrupted update.
  values.clear();
  scenes.length = 0;
  childRenders = 0;
  Object.assign(globalThis, {
    fetch: async (path: string) => {
      if (path.startsWith('/api/system/operation-status')) return Response.json({ state: 'recovery', stage: 'recovering', operation: 'update' });
      if (path === '/recovery/api/status') return feed({ id, targetTag, state: 'interrupted', phase: 'starting' });
      if (path === '/api/system/build') return Response.json({ version: 'v0.9.1' });
      if (path === '/api/host-updates/status')
        return Response.json({ available: true, job: { id, targetTag, state: 'interrupted', phase: 'starting', message: 'The disk is full.' } });
      return new Response(null, { status: 503 });
    },
  });
  await loadOperationStatus(true);
  const fresh = createRoot(container() as unknown as HTMLElement);
  await act(async () => {
    fresh.render(
      <OperationBoundary>
        <Child />
      </OperationBoundary>,
    );
  });
  expect(scenes.filter((scene) => scene.open).at(-1)).toMatchObject({
    variant: 'update',
    status: 'Update interrupted',
    detail: 'The disk is full.',
  });
  expect(childRenders).toBe(0);
  await act(async () => fresh.unmount());
  globalThis.fetch = previousFetch;
  void loadOperationStatus(true);
}
const results = [];
for (const kind of ['active', 'terminal-hint', 'reported', 'cached', 'failed', 'interrupted', 'expired', 'unrelated-restore'] as const) {
  cached = kind === 'cached';
  const stopped = kind === 'failed' || kind === 'interrupted';
  progressState = stopped ? kind : 'running';
  liveProgress = kind === 'reported' || cached || stopped;
  values.clear();
  scenes.length = 0;
  loaderMounts = 0;
  childRenders = 0;
  const marker = {
    version: 1,
    jobId: id,
    operation: kind === 'unrelated-restore' ? 'restore' : 'update',
    savedAt: Date.now() - (kind === 'expired' ? 31 * 60_000 : 0),
    phase: 'running',
    ...(kind === 'unrelated-restore' ? {} : { targetTag: 'v0.9.2', corePhase: kind === 'terminal-hint' ? 'ready' : 'downloading' }),
  };
  storage.setItem(operationContinuityStorageName, JSON.stringify(marker));
  const root = createRoot(container() as unknown as HTMLElement);
  await act(async () => {
    root.render(
      <OperationBoundary>
        <Child />
      </OperationBoundary>,
    );
  });
  const open = scenes.filter((value) => value.open).at(-1);
  if (stopped) {
    expect(open?.status).toBe(kind === 'failed' ? 'Update failed' : 'Update interrupted');
    expect(open?.detail).toBe('Open Sentinel to see what happened.');
    expect(childRenders).toBe(0);
  } else if (kind === 'cached') {
    expect(open?.status).toBe('Preparing update');
    expect(open?.detail).toBeUndefined();
    expect(open?.progress).toBeUndefined();
    expect(childRenders).toBe(0);
  } else if (kind === 'active' || kind === 'terminal-hint' || kind === 'reported') {
    expect(open?.title).toBe('Orbis 0.9.2');
    // What Orbis was doing last still holds, and nobody has to do anything about it.
    expect(open?.status).toBe({ reported: 'Starting Orbis', active: 'Downloading Orbis', 'terminal-hint': 'Finishing the update' }[kind]);
    expect(open?.detail).toBeUndefined();
    expect(open?.actions).toBeFalsy();
    expect(open?.variant).toBe('update');
    expect(open?.progress).toBeUndefined();
    expect(childRenders).toBe(0);
  } else {
    expect(open).toBeUndefined();
    expect(loaderMounts).toBe(1);
    expect(childRenders).toBe(0);
  }
  await act(async () => {
    root.unmount();
  });
  results.push({ kind, progressVisibleBeforeNetwork: Boolean(open), workspaceReleased: childRenders > 0 });
}
values.clear();
scenes.length = 0;
const root = createRoot(container() as unknown as HTMLElement);
const lastOpen = () => scenes.filter((scene) => scene.open).at(-1);
await act(async () => {
  root.render(
    <OperationBoundary>
      <Child />
    </OperationBoundary>,
  );
});
let sent!: () => void;
let complete!: () => void;
let starting!: Promise<void>;
await act(async () => {
  starting = duringCoreUpdateRequest(
    (submitted) => {
      sent = submitted;
      return new Promise<void>((resolve) => {
        complete = resolve;
      });
    },
    { targetTag: 'v0.9.2' },
  );
});
const preparationReadout = { title: 'Orbis 0.9.2', variant: 'update', detail: 'Checking the release and available storage.' };
expect(lastOpen()).toMatchObject({ ...preparationReadout, status: 'Preparing update' });
await act(async () => {
  sent();
});
expect(lastOpen()).toMatchObject({ ...preparationReadout, status: 'Suspending Orbis' });
await act(async () => {
  publishAcceptedCoreUpdate({ id, targetTag: 'v0.9.2' });
  complete();
  await starting;
});
expect(lastOpen()).toMatchObject({ ...preparationReadout, status: 'Preparing update' });
expect(scenes.slice(scenes.findIndex((scene) => scene.open)).every((scene) => scene.open)).toBe(true);
await act(async () => {
  root.unmount();
});
forgetAcceptedCoreUpdate(id);
results.push({ kind: 'prepare-to-accepted', progressVisibleBeforeNetwork: true, workspaceReleased: false });
for (const kind of ['submitted-before-reply', 'unrelated-progress', 'matched-progress', 'matched-terminal'] as const) {
  values.clear();
  scenes.length = 0;
  childRenders = 0;
  liveProgress = kind !== 'submitted-before-reply';
  progressId = kind === 'unrelated-progress' ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : id;
  progressState = kind === 'matched-terminal' ? 'complete' : 'running';
  await expect(
    duringCoreUpdateRequest(
      async (submit) => {
        submit(id);
        throw new Error('The page reloaded before the response');
      },
      { targetTag: 'v0.9.2' },
    ),
  ).rejects.toThrow('The page reloaded before the response');
  expect(readSubmittedCoreUpdate()).toMatchObject({ id, targetTag: 'v0.9.2', operation: 'update' });
  expect(readSubmittedCoreUpdate(Date.now() + 130_000)?.id).toBe(id);
  expect(readSubmittedCoreUpdate(Date.now() + 30 * 60_000)).toBeNull();
  // A fresh tab instance has only the persisted receipt.
  const saved = new Map(values);
  forgetSubmittedCoreUpdate(id);
  for (const [key, value] of saved) values.set(key, value);
  const recoveredRoot = createRoot(container() as unknown as HTMLElement);
  await act(async () => {
    recoveredRoot.render(
      <OperationBoundary>
        <Child />
      </OperationBoundary>,
    );
  });
  const matched = kind === 'matched-progress' || kind === 'matched-terminal';
  const status = kind === 'matched-progress' ? 'Starting Orbis' : kind === 'matched-terminal' ? 'Finishing the update' : 'Preparing update';
  expect(lastOpen()).toMatchObject({ title: 'Orbis 0.9.2', status, variant: 'update' });
  if (!matched) expect(lastOpen()?.detail).toBe('Checking update status.');
  expect(Boolean(readSubmittedCoreUpdate())).toBe(!matched);
  expect(childRenders).toBe(0);
  await act(async () => {
    recoveredRoot.unmount();
  });
  results.push({ kind, progressVisibleBeforeNetwork: true, workspaceReleased: false });
}
// A lost response in an already mounted tab must not reveal the dashboard,
// even without storage, while idle status and another job are visible.
const { applyCoreUpdate } = await import('@/desktop/core-update-api');
for (const source of ['progress', 'host'] as const) {
  values.clear();
  scenes.length = 0;
  let posts = 0;
  let matched = false;
  const job = () => ({ id: matched ? id : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', targetTag: 'v0.9.2', state: 'running', phase: 'starting' });
  Object.assign(globalThis, {
    sessionStorage: undefined,
    fetch: async (path: string) => {
      if (path.endsWith('/apply')) {
        posts++;
        throw new DOMException('The signal timed out', 'TimeoutError');
      }
      if (path.startsWith('/api/system/operation-status')) return Response.json({ state: 'idle' });
      if (path === '/api/system/build') return Response.json({ version: 'v0.9.1' });
      if (path === '/api/host-updates/status') return Response.json({ available: true, job: source === 'host' ? job() : null });
      if (path === '/recovery/api/status') return feed(source === 'progress' ? job() : null);
      return new Response(null, { status: 503 });
    },
  });
  const tab = createRoot(container() as unknown as HTMLElement);
  await act(async () =>
    tab.render(
      <OperationBoundary>
        <Child />
      </OperationBoundary>,
    ),
  );
  await act(async () => {
    await expect(
      duringCoreUpdateRequest(
        async (submit) => {
          submit(id);
          await applyCoreUpdate(id, 'v0.9.2');
        },
        { targetTag: 'v0.9.2' },
      ),
    ).rejects.toThrow('Waiting for Orbis');
  });
  expect(scenes.at(-1)).toMatchObject({ open: true, detail: 'Checking update status.' });
  matched = true;
  await act(async () => refocus?.());
  expect(lastOpen()).toMatchObject({ title: 'Orbis 0.9.2', status: 'Starting Orbis' });
  expect(scenes.slice(scenes.findIndex((scene) => scene.open)).every((scene) => scene.open)).toBe(true);
  expect(posts).toBe(1);
  await act(async () => tab.unmount());
  Object.assign(globalThis, { sessionStorage: storage });
}
process.stdout.write(JSON.stringify(results));
