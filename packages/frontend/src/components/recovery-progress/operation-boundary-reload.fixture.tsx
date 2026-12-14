import { expect, mock } from 'bun:test';
import { act } from 'react';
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
};
doc.defaultView = win;
Object.assign(globalThis, { window: win, document: doc, sessionStorage: storage, IS_REACT_ACT_ENVIRONMENT: true });

let childRenders = 0;
let startupRenders = 0;
const scenes: Array<{ open: boolean; title: string; status?: string; detail?: string; variant: string; progress?: number }> = [];
mock.module('react-router', () => ({
  useLocation: () => ({ pathname: '/dashboard' }),
  useNavigate: () => () => undefined,
  useRevalidator: () => ({
    revalidate() {
      return undefined;
    },
  }),
}));
mock.module('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
mock.module('@/components/recovery-progress/use-operation-departure', () => ({ useOperationDeparture: () => ({ departing: false }) }));
mock.module('@/components/startup/startup-surface', () => ({
  StartupSurface: () => {
    startupRenders++;
    return null;
  },
}));
mock.module('@/components/recovery-progress/recovery-scene', () => ({
  RecoveryScene: (value: (typeof scenes)[number]) => {
    scenes.push(value);
    return null;
  },
}));
mock.module('@/components/ui/Dialog', () => ({ Dialog: () => null, DialogContent: () => null, DialogHeader: () => null, DialogTitle: () => null }));
mock.module('@/components/ui/Input', () => ({ Input: () => null }));
mock.module('@/components/ui/Button', () => ({ Button: () => null }));
mock.module('@/modules/system-reset/system-reset', () => ({ SystemResetWizard: () => null }));
mock.module('@/modules/system-backups/backup-api', () => ({
  backupRequest: () => {
    throw new Error('Unexpected restore action');
  },
}));
const { OperationBoundary } = await import('./operation-boundary');
const { operationContinuityStorageName } = await import('./operation-continuity');
const { duringCoreUpdateRequest, forgetAcceptedCoreUpdate, publishAcceptedCoreUpdate, readSubmittedCoreUpdate } = await import(
  '@/desktop/core-update-request'
);
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
let liveProgress = false;
let progressId = id;
let progressState = 'running';
Object.assign(globalThis, {
  fetch: (path: string) =>
    liveProgress && path === '/api/system/core-update-progress'
      ? Promise.resolve(
          new Response(JSON.stringify({ version: 1, job: { id: progressId, targetTag: 'v0.9.2', state: progressState, phase: 'starting' } })),
        )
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
// Once the new dashboard has verified its boot, a later Host outage
// must not resurrect the previous install or keep polling its progress.
{
  const previousFetch = globalThis.fetch;
  const targetTag = 'v0.9.2';
  let hostReads = 0;
  const marker = { version: 1, jobId: id, operation: 'update', savedAt: Date.now(), phase: 'booting', targetTag, corePhase: 'ready' };
  storage.setItem(operationContinuityStorageName, JSON.stringify(marker));
  Object.assign(globalThis, {
    fetch: async (path: string) => {
      if (path.startsWith('/api/system/operation-status')) return Response.json({ state: 'idle' });
      if (path === '/api/system/build') return Response.json({ version: targetTag });
      if (path !== '/api/host-updates/status' || ++hostReads > 1) return new Response(null, { status: 503 });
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
  expect(childRenders).toBeGreaterThan(0);
  expect(refocus).toBeDefined();
  await act(async () => refocus?.());
  expect(hostReads).toBe(1);
  expect(scenes.at(-1)?.open).toBe(false);
  expect(storage.getItem(operationContinuityStorageName)).toBeNull();
  await act(async () => boot.unmount());
  globalThis.fetch = previousFetch;
  const { loadOperationStatus } = await import('./operation-status');
  void loadOperationStatus(true);
}
const results = [];
for (const kind of ['active', 'terminal-hint', 'reported', 'expired', 'unrelated-restore'] as const) {
  liveProgress = kind === 'reported';
  values.clear();
  scenes.length = 0;
  startupRenders = 0;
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
  if (kind === 'active' || kind === 'terminal-hint' || kind === 'reported') {
    expect(open?.title).toBe('Orbis 0.9.2');
    expect(open?.status).toBe(kind === 'reported' ? 'Starting Orbis' : 'Reconnecting to update progress');
    expect(open?.variant).toBe('update');
    expect(open?.progress).toBeUndefined();
    expect(childRenders).toBe(0);
  } else {
    expect(open).toBeUndefined();
    expect(startupRenders).toBeGreaterThan(0);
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
expect(lastOpen()).toMatchObject({ title: 'Orbis 0.9.2', status: 'Preparing update' });
await act(async () => {
  sent();
});
expect(lastOpen()).toMatchObject({ title: 'Orbis 0.9.2', status: 'Suspending Orbis' });
await act(async () => {
  publishAcceptedCoreUpdate({ id, targetTag: 'v0.9.2' });
  complete();
  await starting;
});
expect(lastOpen()).toMatchObject({ title: 'Orbis 0.9.2', status: 'Preparing update' });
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
  expect(readSubmittedCoreUpdate(Date.now() + 45_000)).toBeNull();
  const recoveredRoot = createRoot(container() as unknown as HTMLElement);
  await act(async () => {
    recoveredRoot.render(
      <OperationBoundary>
        <Child />
      </OperationBoundary>,
    );
  });
  const matched = kind === 'matched-progress' || kind === 'matched-terminal';
  const status = kind === 'matched-progress' ? 'Starting Orbis' : kind === 'matched-terminal' ? 'Verifying Orbis' : 'Preparing update';
  expect(lastOpen()).toMatchObject({ title: 'Orbis 0.9.2', status, variant: 'update' });
  if (!matched) expect(lastOpen()?.detail).toBe('Checking whether Orbis Host accepted the request.');
  expect(Boolean(readSubmittedCoreUpdate())).toBe(!matched);
  expect(childRenders).toBe(0);
  await act(async () => {
    recoveredRoot.unmount();
  });
  results.push({ kind, progressVisibleBeforeNetwork: true, workspaceReleased: false });
}
process.stdout.write(JSON.stringify(results));
