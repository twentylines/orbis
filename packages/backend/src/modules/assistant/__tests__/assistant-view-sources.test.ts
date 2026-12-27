import type { AssistantMessage } from '@runtipi/common/schemas/assistant';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { expect, it } from 'vitest';
import type { AgentApi } from '../../agent-access/agent-api';
import { Secrets } from '../assistant-secrets';
import { showView } from '../assistant-view';
import { fillView, type Peer, ranked, writtenView, peerViewData, viewSources } from '../assistant-view-sources';

const GB = 1024 ** 3;
const app = (id: string, name: string, status = 'running', version = 1) => ({
  app: { status, port: 8096, openPort: true, version, createdAt: 1, config: {} },
  info: { urn: `${id}:store`, name, version: '1.0', port: 8096, form_fields: [] },
  metadata: { latestVersion: 2, latestDockerVersion: '2.0' },
});
const task = (id: string, more: object) => ({ id, appUrn: `${id}:store`, createdAt: '2026-01-01', updatedAt: '2026-01-01', ...more });
const container = (id: string, cpuPercent: number, more: object = {}) => ({
  appUrn: `${id}:store`,
  name: id,
  health: 'healthy',
  cpuPercent,
  memoryBytes: cpuPercent * GB,
  receivedBytes: GB,
  transmittedBytes: GB,
  ...more,
});
const read: Record<string, unknown> = {
  '/apps/installed': { installed: [app('films', 'Films', 'stopped'), app('photos', 'Photos', 'running', 2), app('notes', 'Notes', 'stopped', 2)] },
  '/tasks': {
    tasks: [
      task('films', { action: 'start', status: 'failed', error: 'Port 8096 is already used by Plex.\nat bind' }),
      task('notes', { action: 'stop', status: 'succeeded' }),
    ],
  },
  '/system/containers': { available: true, containers: [container('photos', 2), container('photos', 1, { name: 'db' }), container('films', 0)] },
  '/system/telemetry': {
    cpu: { scope: 'host-proc', totalPercent: 6.4 },
    memory: { scope: 'host-proc', totalBytes: 8 * GB, availableBytes: 2 * GB },
    filesystems: [{ mount: '/core', sizeBytes: 100, usedBytes: 11 }],
  },
  '/system/host-telemetry': { available: true, stale: false, filesystems: [{ mount: '/', sizeBytes: 100, usedBytes: 57, availableBytes: 40 }] },
  '/system/installed-software': { osName: 'Debian', osVersion: '13', dockerVersion: '29.1' },
  '/system/build': { version: '0.9.15' },
};
const settings = { internalIp: '10.0.0.2', listenIp: '0.0.0.0', port: 80, sslPort: 443, localDomain: 'home.lan' };
const message = (parts: unknown[] = []) => fromAny<AssistantMessage, unknown>({ id: 'answer', role: 'assistant', at: 1, parts });
async function show(
  source: string,
  { routes = {}, parts, ...more }: { routes?: object; parts?: unknown[]; app?: string; rows?: unknown; peer?: () => Promise<Peer> } = {},
) {
  const known = { ...read, ...routes } as Record<string, unknown>;
  const api = fromPartial<AgentApi>({ get: async (route: string) => known[route] ?? {}, call: async () => ({ userSettings: settings, user: {} }) });
  const answer = message(parts);
  const filled = await fillView(source, { api, message: answer, ...more });
  const { shown } = JSON.parse(showView(answer, { title: filled.title }, new Secrets(), undefined, filled.source)) as { shown: string };
  const part = answer.parts.at(-1);
  if (part?.type !== 'view') throw new Error('no view');
  return { shown: shown.replaceAll('\u00a0', ' '), view: part.view, rows: part.view.lists['own.rows'] ?? [] };
}

it('puts the apps that need somebody first and says why they stopped', async () => {
  const { rows, view } = await show('apps');
  expect(view.kind).toBe('apps');
  expect(rows).toMatchObject([
    { title: 'Films', level: 'error', line: 'Port 8096 is already used by Plex.', action: 'start' },
    { title: 'Notes', level: 'success', state: 'Off', action: 'start' },
    { title: 'Photos', level: 'success', state: 'Running' },
  ]);
  const { rows: ill } = await show('apps', {
    app: 'photos:store',
    routes: { '/system/containers': { available: true, containers: [container('photos', 1, { health: 'unhealthy' })] } },
  });
  expect(ill).toMatchObject([{ title: 'Photos', level: 'warning', action: 'logs' }]);
  await expect(show('apps', { app: 'nothing:store' })).rejects.toThrow('not installed');
});

it('adds up the containers of an app and keeps the small ones in one row', async () => {
  expect((await show('cpu')).rows).toEqual([{ title: 'Photos', icon: 'photos:store', value: 3, share: 100 }]);
  expect((await show('memory')).shown).toContain('3.0 GB');
  const rows = ranked(Array.from({ length: 10 }, (_, index) => ({ title: `App ${index}`, value: index + 1 })));
  expect(rows).toHaveLength(7);
  expect(rows.at(-1)).toMatchObject({ title: '4 others', value: 10, share: 100 });
  await expect(show('cpu', { routes: { '/system/containers': { available: false } } })).rejects.toThrow('Docker');
});

it('tells a fine backup from one that needs somebody', async () => {
  const lane = (more: object) => ({
    routes: {
      '/system-backups/history': {
        available: true,
        moments: [
          { at: 1e12, apps: [{ complete: false }] },
          { at: 9e11, apps: [] },
        ],
        ...more,
      },
    },
  });
  const partial = await show('backups', lane({ next: 2e12, place: { state: 'ready', freeBytes: GB } }));
  expect(partial.view.values).toMatchObject({ 'own.level': 'warning', 'own.last': 1e12, 'own.kept': 2 });
  expect(partial.shown).toContain('incomplete');
  expect(partial.shown).toContain('1 GB');
  expect((await show('backups', lane({ moments: [{ at: Date.now(), whole: true, apps: [] }] }))).view.values['own.level']).toBe('success');
  expect(partial.view.lists['own.moments']).toMatchObject([{ level: 'success' }, { level: 'warning' }]);
  expect((await show('backups', lane({ place: { state: 'away' } }))).shown).toContain('The disk is not connected');
  expect((await show('backups', lane({ moments: [] }))).shown).toContain('No backup yet');
});

it('writes updates and what this answer changed as before and after', async () => {
  const { rows, view } = await show('updates');
  expect(rows).toMatchObject([{ title: 'Films', before: '1.0', after: '2.0' }]);
  expect(view.values['own.action']).toBe('update');
  const parts = [{ type: 'action', state: 'done', approval: { changes: [{ label: 'Port', before: '80', after: '8080' }] } }];
  expect((await show('changes', { parts })).rows).toMatchObject([{ title: 'Port', before: '80', after: '8080' }]);
  await expect(show('changes', { parts: [{ ...parts[0], state: 'failed' }] })).rejects.toThrow('Nothing was changed');
});

it('describes this server, a paired one and one that is away', async () => {
  expect((await show('server')).view.values).toMatchObject({
    'own.name': 'This server',
    'own.address': '10.0.0.2',
    'own.cpu': 6.4,
    'own.disk': 57,
    'own.memory': 75,
  });
  const about = { name: 'Hades', url: 'http://10.0.0.3/' };
  const paired = await show('server', {
    rows: [{ title: 'Model', value: 'a guess' }],
    peer: async () => ({
      ...about,
      latency: 3,
      read: {
        hardware: {
          model: 'OptiPlex',
          processor: 'Intel',
          graphics: ['UHD'],
          drives: [{ kind: 'SSD', name: 'Example', sizeBytes: 512 * GB, serial: 'private' }],
        },
        usage: { memoryBytes: 32 * GB },
        software: { dockerVersion: '29.1' },
      },
    }),
  });
  expect(paired.view.values).toMatchObject({ 'own.model': 'OptiPlex', 'own.latency': 3, 'own.state': 'Online' });
  expect(paired.rows).toMatchObject([
    { title: 'Processor', value: 'Intel' },
    { title: 'Memory', value: '32 GB' },
    { title: 'Graphics', value: 'UHD' },
    { title: 'SSD', value: 'Example 512 GB' },
    { title: 'Docker', value: '29.1' },
  ]);
  expect(JSON.stringify(paired)).not.toMatch(/private|guess/);
  const stale = await show('server', {
    routes: { '/system/host-telemetry': { available: true, stale: true, filesystems: [{ mount: '/', sizeBytes: 100, usedBytes: 57 }] } },
  });
  expect(stale.view.values['own.disk']).toBe(11);
  const away = await show('server', { peer: async () => about });
  expect(away.view.values).toMatchObject({ 'own.state': 'Offline', 'own.level': 'error', 'own.address': '10.0.0.3' });
  expect(away.rows).toEqual([]);
});

it('draws the rows of the AI, and refuses bars without numbers', () => {
  expect(writtenView('facts', [{ title: 'People', value: 3 }], undefined).data).toMatchObject({ rows: [{ title: 'People', value: '3' }] });
  expect(() => writtenView('bars', [{ title: 'Photos', value: '3 GB' }], 'bytes')).toThrow('number');
  expect(() => writtenView('bars', [{ value: 3 }], 'bytes')).toThrow('title');
  expect(() => writtenView('facts', [], undefined)).toThrow('Send rows');
});

it('uses a source directly and leaves the figures and rows to the view', async () => {
  const { rules } = await import('../assistant-text');
  expect(rules).toContain('show_view with source directly');
  expect(rules).toContain('at most two short sentences');
  expect(rules).not.toContain('After disk_use');
  const { shown } = await show('server');
  expect(shown.match(/57%/g)).toHaveLength(1);
  expect(shown).not.toMatch(/\[bar|\[status/);
});

const docker = {
  '/docker-apps': {
    apps: [
      { id: 'a', name: 'whoami', running: 1 },
      { id: 'b', name: 'old-blog', running: 0 },
    ],
  },
};
it('shows nothing but what runs, together with apps that Orbis did not install', async () => {
  const { rows, view } = await show('running', { routes: docker });
  expect(rows.map(({ title }) => title)).toEqual(['Photos', 'whoami']);
  expect(view.values).toMatchObject({ 'own.running': 2, 'own.only': 'running' });
  await expect(show('running', { routes: { '/apps/installed': { installed: [app('films', 'Films', 'stopped')] } } })).rejects.toThrow(
    'No app is running',
  );
});

it('names the paired server, and reads the app list of one that is too old for the view', async () => {
  const listed = {
    apps: [
      { app: 'films:store', name: 'Films', status: 'stopped' },
      { app: 'photos:store', name: 'Photos', status: 'running' },
    ],
    total: 2,
  };
  const remoteApps = async () => listed;
  const remoteView = async () => Promise.reject(new Error('Update Orbis on that server'));
  const peer = async () => ({ name: 'Hades', url: 'http://hades' });
  const more = { api: fromPartial<AgentApi>({}), peer, place: 'Hades', remoteView };
  const { source } = await fillView('running', { ...more, remoteApps });
  expect(source.data).toMatchObject({ running: 1, only: 'running', place: 'Hades', rows: [{ title: 'Photos' }] });
  await expect(fillView('running', more)).rejects.toThrow('Update Orbis');

  const asked: unknown[] = [];
  const stuck = async (input: Record<string, unknown>) => {
    asked.push(input.cursor);
    return { apps: asked.length > 1 ? [] : [{ app: 'films:store', name: 'Films', status: 'running' }], next: 1 };
  };
  await fillView('running', { ...more, remoteApps: stuck });
  expect(asked).toEqual([undefined, 1]);
});

it('does not lose stopped apps after the first page', async () => {
  const installed = Array.from({ length: 51 }, (_, n) => app(`app${n}`, `App ${n}`, n === 50 ? 'stopped' : 'running'));
  const { rows, view } = await show('apps', { routes: { '/apps/installed': { installed } } });
  expect(rows[0]?.title).toBe('App 50');
  expect(view.values['own.running']).toBe(50);
});

it('draws every other paired source from target data without buttons that could change local apps', async () => {
  const remote = fromPartial<AgentApi>({
    get: async (path: string) => (path === '/system-backups/history' ? { available: true, moments: [{ at: 1e12 }] } : (read[path] ?? {})),
    call: async () => ({ userSettings: settings, user: {} }),
  });
  const sources = viewSources.filter((name) => !['storage', 'server', 'changes'].includes(name));
  const expected: Record<string, string> = {
    apps: 'Films',
    running: 'Photos',
    addresses: '10.0.0.2',
    backups: 'Kept',
    updates: 'Films',
    cpu: 'Photos',
    memory: 'Photos',
    network: 'Photos',
  };
  for (const source of sources) {
    const answer = message();
    const filled = await fillView(source, {
      api: fromPartial({}),
      message: answer,
      peer: async () => ({ name: 'Blue', url: 'http://blue' }),
      remoteView: (input) => peerViewData(input, remote),
    });
    const result = showView(answer, { title: filled.title }, new Secrets(), undefined, filled.source);
    expect(result, source).toContain(expected[source]);
    expect(JSON.stringify(filled.source.data)).not.toMatch(/"action":"(start|logs|update)"/);
  }
  const changes = await fillView('changes', {
    target: 'blue',
    api: fromPartial({}),
    message: message(
      ['blue', 'amber'].map((id) => ({ type: 'action', server: { id }, state: 'done', approval: { changes: [{ label: id, after: 'done' }] } })),
    ),
  });
  expect(changes.source.data).toMatchObject({ rows: [{ title: 'blue' }] });
});
