import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import { AgentApi } from '../agent-api';
import { checkInput } from '../agent-input';
import { ToolError } from '../agent-input';
import { agentEffects, planOf } from '../agent-effects';
import { type Target, agentTools } from '../agent-tools';

const app = 'demo:store';
const task = 'a'.repeat(36);
const drive = `drive:${'a'.repeat(24)}`;

const run = async (name: string, input: Record<string, unknown>, targets?: Target[]) => {
  const sent: unknown[] = [];
  const method =
    (verb: string) =>
    async (...values: unknown[]) => {
      sent.push(verb, ...values);
    };
  const api = fromPartial<AgentApi>({
    call: async () => ({ userSettings: {} }),
    get: async (route: string) =>
      route === '/apps/:urn' ? { app: { ignoredVersion: null }, metadata: { latestVersion: 2 } } : { rule: { mode: 'disabled' } },
    post: method('POST'),
    put: method('PUT'),
    patch: method('PATCH'),
  });
  const tool = agentTools[name];
  if (!tool) throw new Error(`There is no ${name}.`);
  await tool.run(checkInput(input, tool.input ?? {}, tool.required), fromPartial({ api, targets, logs: vi.fn() }));
  return sent;
};

it('shares concurrent app reads within one plan and refreshes the installation for each new check', async () => {
  const api = new AgentApi(1, 3, { name: 'Assistant', rights: [] }, (key) => key);
  const read = vi.spyOn(api, 'call');
  const plan = () => planOf('control_app', { app, action: 'stop' }, api);
  for (const id of [1, 2]) {
    read.mockResolvedValueOnce({ app: { id, createdAt: id }, info: { urn: app }, metadata: {} });
    expect((await plan()).targets).toEqual([{ app, id, createdAt: id }]);
    expect(read).toHaveBeenCalledTimes(id);
  }
  read.mockRejectedValueOnce(new Error('unavailable'));
  await expect(plan()).rejects.toThrow('unavailable');
  read.mockResolvedValueOnce({ app: null, info: { urn: app }, metadata: {} });
  await expect(plan()).rejects.toThrow('not installed');
  expect(read).toHaveBeenCalledTimes(4);
});

it.each([
  ['cancel_task', { app, task }, ['POST', '/app-lifecycle/:urn/jobs/:task/cancel', { urn: app, task }]],
  ['skip_app_update', { app }, ['PATCH', '/apps/:urn/:change', { urn: app, change: 'ignore-version' }]],
  ['skip_app_update', { app, skip: false }, ['PATCH', '/apps/:urn/:change', { urn: app, change: 'unignore-version' }]],
  ['set_app_automatic_updates', { app, mode: 'off' }, ['PUT', '/host-updates/automatic/apps/:urn', { urn: app }, { mode: 'disabled' }]],
  [
    'set_app_automatic_updates',
    { app, mode: 'own time', time: '03:30' },
    ['PUT', '/host-updates/automatic/apps/:urn', { urn: app }, { mode: 'custom', time: '03:30' }],
  ],
  ['change_settings', { maxBackups: 3 }, ['PATCH', '/user-settings', {}, { maxBackups: 3 }]],
  ['test_drive', { drive, test: 'short' }, ['POST', '/host-updates/drives/test', {}, { id: drive, kind: 'short' }]],
])('%s uses the route of the dashboard', async (name, input, sent) => {
  expect(await run(name, input)).toEqual(sent);
});

it.each([
  ['change_settings', {}],
  ['change_settings', { domain: 'evil.test' }],
  ['change_settings', { maxBackups: 1000 }],
  ['set_app_automatic_updates', { app, mode: 'own time' }],
  ['set_app_automatic_updates', { app, mode: 'off', time: '03:30' }],
  ['test_drive', { drive: '/dev/sda', test: 'short' }],
  ['control_all_apps', { action: 'uninstall' }],
])('%s refuses what the dashboard would not offer', async (name, input) => {
  await expect(run(name, input)).rejects.toThrow();
});

it('can show what every changing tool would do', () => {
  const changing = Object.entries(agentTools).flatMap(([name, { access, prepares, outside }]) =>
    access === 'view' || prepares === true || outside ? [] : [name],
  );
  expect(Object.keys(agentEffects).sort()).toEqual(changing.sort());
});

const urn = 'demo:store';
const answers: Record<string, unknown> = {
  '/apps/:urn': {
    app: {
      id: 7,
      createdAt: 5,
      status: 'running',
      version: 1,
      openPort: true,
      port: 8080,
      exposed: false,
      config: { USERNAME: 'me', LOGIN: 'old', maxBackups: 2 },
      settingsRevision: 'r1',
    },
    info: {
      urn,
      name: 'Demo',
      version: '1.0',
      port: 8080,
      form_fields: [
        { env_variable: 'USERNAME', type: 'text', label: 'Name' },
        { env_variable: 'LOGIN', type: 'password', label: 'Password' },
      ],
    },
    metadata: { latestVersion: 2, latestDockerVersion: '1.1' },
  },
  '/api/app-context': { userSettings: { localDomain: 'home.test', maxBackups: 3, guestDashboard: false } },
  '/apps/installed': {
    installed: [
      {
        app: { id: 7, createdAt: 5, status: 'running', version: 1 },
        info: { urn, name: 'Demo', version: '1.0' },
        metadata: { latestVersion: 2, latestDockerVersion: '1.1' },
      },
      {
        app: { id: 8, createdAt: 6, status: 'running', version: 1 },
        info: { urn: 'demo:other', name: 'Demo', version: '3' },
        metadata: { latestVersion: 2, latestDockerVersion: '4' },
      },
      {
        app: { id: 9, createdAt: 6, status: 'running', version: 1, ignoredVersion: 2 },
        info: { urn: 'skipped:store', name: 'Skipped' },
        metadata: { latestVersion: 2 },
      },
      { app: { id: 10, createdAt: 6, status: 'stopped', version: 2 }, info: { urn: 'quiet:store', name: 'Quiet' }, metadata: { latestVersion: 2 } },
    ],
  },
  '/links': { links: [{ id: 1, title: 'Old', url: 'https://a.test/s/abc', isVisibleOnGuestDashboard: false }] },
  '/host-updates/automatic': { settings: { orbis: { enabled: true }, apps: { enabled: false }, schedule: { time: '03:00' } } },
  '/host-updates/automatic/system': { settings: { enabled: false } },
  '/host-updates/automatic/apps/:urn': { rule: { mode: 'disabled' }, shared: { time: '03:00' }, available: true },
  '/backups/:urn': { data: [{ id: 'one.tar.gz', date: Date.UTC(2026, 0, 2, 3, 4) }], lastPage: 1 },
};
const get = async (route: string) => answers[route];
const api = fromPartial<AgentApi>({ get, call: (_method: string, route: string) => get(route) });
it('points to the app page instead of offering an unreviewed Umbrel access change', async () => {
  const app = answers['/apps/:urn'] as { info: Record<string, unknown> };
  const review = fromPartial<AgentApi>({
    get: async (route: string) =>
      route.endsWith('/compose-diff') ? { accessReview: { items: ['extra port'] } } : { ...app, info: { ...app.info, catalog_format: 'umbrel' } },
  });
  await expect(agentEffects.update_app?.({ app: urn }, review)).rejects.toThrow('Open the app page');
});

const effects = async (name: string, input: Record<string, unknown>) => {
  const described = await agentEffects[name]?.(input, api);
  return (Array.isArray(described) ? described : described?.effects)?.map(({ label, value }) => `${label}: ${value}`);
};

it.each([
  [
    'change_app_settings',
    { app: urn, settings: { openPort: false, exposedLocal: true, LOGIN: 'new', USERNAME: 'me' } },
    [
      `App: ${urn}`,
      'Port open on this network: 8080 → None',
      'Local address: None → demo-store.home.test',
      'Password: Hidden → [hidden]',
      'Everything else: Stays as it is',
      'Used: After the next restart of the app',
    ],
  ],
  [
    'update_app',
    { app: urn },
    [`App: ${urn}`, 'Version: 1.0 → 1.1', 'Backup first: Yes', 'Backups that are kept: The last 2, older ones are deleted'],
  ],
  ['update_app', { app: urn, back_up: false }, [`App: ${urn}`, 'Version: 1.0 → 1.1', 'Backup first: No']],
  [
    'update_all_apps',
    {},
    [
      'Apps: Demo (demo:store): 1.0 → 1.1\nDemo (demo:other): 3 → 4',
      'Backup first: Yes',
      'Backups that are kept: As set for each app, older ones are deleted',
    ],
  ],
  ['control_all_apps', { action: 'stop' }, ['Apps: Demo (demo:store)\nDemo (demo:other)\nSkipped (skipped:store)']],
  ['control_all_apps', { action: 'start' }, ['Apps: Quiet (quiet:store)']],
  ['remove_link', { id: 1 }, ['Title: Old', 'Address: https://a.test/[hidden]']],
  ['save_link', { id: 1, url: 'https://b.test/mine' }, ['Address: https://a.test/[hidden] → https://b.test/mine', 'Everything else: Stays as it is']],
  ['save_link', { id: 1, title: 'New' }, ['Title: Old → New', 'Everything else: Stays as it is']],
  [
    'save_link',
    { title: 'New', url: 'https://b.test' },
    ['Title: New', 'Address: https://b.test', 'Description: Empty', 'Picture: Empty', 'On the guest dashboard: No'],
  ],
  [
    'change_settings',
    { guestDashboard: true, maxBackups: 0 },
    ['Dashboard for visitors who are not signed in: No → Yes', 'Backups that are kept for each app: The last 3, older ones are deleted → All'],
  ],
  ['set_automatic_updates', { apps: true }, ['Apps update by themselves: No → Yes', 'Everything else: Stays as it is']],
  [
    'restore_app_backup',
    { app: urn, backup: 'one.tar.gz' },
    [`App: ${urn}`, 'Backup: one.tar.gz', 'Made: 2026-01-02 03:04 UTC', 'Current app data: Is replaced', 'Backup first: No'],
  ],
])('%s shows all that would really apply', async (name, input, rows) => {
  expect(await effects(name, input)).toEqual(rows);
});

it.each([
  ['install_app', { app: urn }],
  ['delete_app_backup', { app: urn, backup: 'gone.tar.gz' }],
  ['change_app_settings', { app: urn, settings: { USERNAME: 'me' } }],
  ['remove_link', { id: 9 }],
])('%s is not suggested when it could not do anything', async (name, input) => {
  await expect(effects(name, input)).rejects.toThrow();
});

it('never promises a backup that the server skips', async () => {
  const saved = answers['/api/app-context'];
  answers['/api/app-context'] = { userSettings: { maxBackups: 3, backupBeforeAppUpdate: false, backupBeforeOrbisUpdate: true } };
  expect(await effects('change_settings', { backupBeforeOrbisUpdate: false })).toEqual(['Backup before Orbis updates: Yes → No']);
  expect(await effects('install_orbis_update', {})).toContain('Apps: Each stops briefly for a Memory Lane backup first');
  const no = 'Backup first: No, this is switched off in the settings';
  expect(await effects('update_app', { app: urn })).toEqual([`App: ${urn}`, 'Version: 1.0 → 1.1', no]);
  expect((await effects('update_all_apps', {}))?.slice(1)).toEqual([no]);
  const { targets } = await planOf('update_app', { app: urn }, api);
  expect(targets).toMatchObject([{ performBackup: false }]);
  answers['/api/app-context'] = saved;
});

it('holds a decision to the installations and versions that were shown', async () => {
  const first = { app: urn, id: 7, createdAt: 5 };
  const second = { app: 'demo:other', id: 8, createdAt: 6 };
  const update = { version: 1, latestVersion: 2, performBackup: true };
  expect((await planOf('uninstall_app', { app: urn }, api)).targets).toEqual([first]);
  expect((await planOf('refresh_app_stores', {}, api)).targets).toEqual([]);
  expect((await planOf('update_all_apps', {}, api)).targets).toEqual([
    { ...first, ...update },
    { ...second, ...update },
  ]);
  expect((await planOf('control_all_apps', { action: 'start' }, api)).targets).toEqual([{ app: 'quiet:store', id: 10, createdAt: 6 }]);
});

it('changes only the installations that a person confirmed', async () => {
  const only = { 'x-orbis-installation': '7-5' };
  const target = { app: urn, id: 7, createdAt: 5 };
  const expected = { version: 1, latestVersion: 2 };
  const update = ['PATCH', '/app-lifecycle/:urn/update', { urn }, { performBackup: false, expected }, only];
  const versions = { ...target, ...expected, performBackup: false };
  expect(await run('control_app', { app: urn, action: 'stop' }, [target])).toEqual([
    'POST',
    '/app-lifecycle/:urn/:action',
    { urn, action: 'stop' },
    {},
    only,
  ]);
  expect(await run('reset_app', { app: urn }, [target])).toEqual(['POST', '/app-lifecycle/:urn/reset', { urn }, {}, only]);
  expect(await run('restore_app_backup', { app: urn, backup: 'one.tar.gz' }, [target])).toEqual([
    'POST',
    '/app-lifecycle/:urn/restore',
    { urn },
    { filename: 'one.tar.gz' },
    only,
  ]);
  expect(await run('update_app', { app: urn }, [versions])).toEqual(update);
  expect(await run('update_all_apps', {}, [versions])).toEqual(update);
  expect(await run('control_all_apps', { action: 'stop' }, [target])).toEqual([
    'POST',
    '/app-lifecycle/:urn/:action',
    { urn, action: 'stop' },
    {},
    only,
  ]);
  expect(await run('update_all_apps', {})).toEqual(['PATCH', '/app-lifecycle/update-all']);
});

it('says which of several apps could not be changed', async () => {
  const post = vi.fn(async (_route: string, { urn: name }: Record<string, unknown>) => {
    if (name === urn) throw new ToolError('It was installed again.');
  });
  const targets = [urn, 'demo:other'].map((name, id) => ({ app: name, id, createdAt: 5 }));
  const stop = (chosen: Target[]) =>
    agentTools.control_all_apps?.run({ action: 'stop' }, fromPartial({ api: fromPartial<AgentApi>({ post }), targets: chosen }));
  expect(await stop(targets)).toMatchObject({ notStarted: ['demo:store: It was installed again.'] });
  expect(post).toHaveBeenCalledTimes(2);
  await expect(stop(targets.slice(0, 1))).rejects.toThrow('It was installed again.');
});

it('saves app settings only over those it has just read', async () => {
  const patch = vi.fn(async (..._values: unknown[]) => ({ requestId: 'x' }));
  const input = { app: urn, settings: { USERNAME: 'you' } };
  await agentTools.change_app_settings?.run(
    input,
    fromPartial({ api: fromPartial<AgentApi>({ get, patch }), targets: [{ app: urn, id: 7, createdAt: 5 }] }),
  );
  expect(patch).toHaveBeenCalledExactlyOnceWith(
    '/app-lifecycle/:urn/update-config',
    { urn },
    expect.objectContaining({ USERNAME: 'you', LOGIN: 'old' }),
    {
      'if-match': '"r1"',
      'x-orbis-installation': '7-5',
    },
  );
});

it('holds a decision to the settings that were there, also to those a card hides or leaves out', async () => {
  const container = { id: 'b'.repeat(64), name: 'web' };
  const link = { id: 1, title: 'Old', url: 'https://a.test/s/abc' };
  const saved = { dockerCompose: null, appEnv: 'KEY=a', isEnabled: true, revision: 'o1' };
  const docker = { id: 'a'.repeat(64), name: 'Web', powerKey: 'c'.repeat(64), containers: [container] };
  const other: Record<string, unknown> = { '/links': { links: [link] }, '/user-config/:urn': saved, '/docker-apps': { apps: [docker] } };
  const patch = vi.fn(async (..._values: unknown[]) => ({ requestId: 'x' }));
  const [put, post] = [vi.fn(async (..._values: unknown[]) => null), vi.fn(async (..._values: unknown[]) => null)];
  const look = async (route: string) => other[route] ?? answers[route];
  const from = fromPartial<AgentApi>({ get: look, call: (_method: string, route: string) => look(route), patch, put, post });
  const cases = [
    ['change_app_settings', { app: urn, settings: { USERNAME: 'you' } }],
    ['set_app_overrides', { app: urn, env: 'KEY=b' }],
    ['control_docker_app', { id: docker.id, action: 'stop' }],
    ['remove_link', { id: 1 }],
  ] as const;
  const plans = () => Promise.all(cases.map(([name, input]) => planOf(name, input, from)));
  const before = await plans();
  expect(before.map(({ seen }) => seen)).toEqual(['r1', 'o1', docker.powerKey, expect.any(String)]);
  expect(await plans()).toEqual(before);

  const { app: installed } = answers['/apps/:urn'] as { app: Record<string, unknown> };
  Object.assign(installed, { settingsRevision: 'r2' });
  Object.assign(link, { url: 'https://a.test/s/xyz' });
  Object.assign(saved, { appEnv: 'KEY=c', revision: 'o2' });
  Object.assign(docker, { powerKey: 'd'.repeat(64) });
  const after = await plans();
  expect(after.map(({ effects }) => effects)).toEqual(before.map(({ effects }) => effects));
  for (const [index, plan] of after.entries()) expect(plan).not.toEqual(before[index]);

  // Changed after even that last look: the server is told what was seen, and refuses it.
  for (const [index, [name, input]] of cases.slice(0, 3).entries())
    await agentTools[name]?.run(input, fromPartial({ api: from, seen: before[index]?.seen }));
  expect(patch.mock.calls[0]?.[3]).toEqual({ 'if-match': '"r1"' });
  expect(put.mock.calls[0]?.[3]).toEqual({ 'if-match': '"o1"' });
  expect(post.mock.calls[0]?.[2]).toEqual({ action: 'stop', powerKey: 'c'.repeat(64) });
  Object.assign(installed, { settingsRevision: 'r1' });
});

it('leaves private paths out of every log and failure', async () => {
  const line = 'GET https://cloud.test/s/Ab3x 200';
  const docker = { id: 'a'.repeat(64), name: 'Web', powerKey: 'c'.repeat(64), containers: [{ id: 'b'.repeat(64), name: 'web' }] };
  const all: Record<string, unknown> = {
    '/docker-apps': { apps: [docker] },
    '/tasks': { tasks: [{ id: task, status: 'failed', finishedAt: 'now', error: line, log: line }] },
    '/user-config/:urn': { dockerCompose: `HOOK: ${line}`, appEnv: null, sourceCompose: null, isEnabled: true },
  };
  const context = {
    api: fromPartial<AgentApi>({ get: async (route: string) => all[route], post: async () => ({ text: line }) }),
    logs: async () => ({ text: line, truncated: false }),
  };
  const said = await Promise.all(
    [
      ['get_app_logs', { app }],
      ['get_docker_app_logs', { id: docker.id }],
      ['list_tasks', {}],
      ['get_task', { task }],
      ['get_app_overrides', { app }],
    ].map(([name, input]) => agentTools[String(name)]?.run(input as Record<string, unknown>, fromPartial(context))),
  );
  for (const one of said) {
    expect(JSON.stringify(one)).toContain('https://cloud.test/s/[hidden] 200');
    expect(JSON.stringify(one)).not.toContain('Ab3x');
  }
});

it('cannot turn an app restore into a server restore or skip the Memory Lane safety copy', async () => {
  const moment = 'history-id';
  const post = vi.fn().mockResolvedValue({ moment, app, withoutSafety: true });
  const api = fromPartial<AgentApi>({ post });
  const restore = (target?: string) =>
    planOf('run_orbis_action', { action: 'memory_lane_restore_app', body: { moment, confirmation: 'replace', app: target } }, api);
  await expect(restore()).rejects.toThrow();
  await expect(restore('')).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
  await expect(restore(app)).rejects.toThrow('safety copy');
  expect(post).toHaveBeenCalledExactlyOnceWith('/system-backups/history/check', {}, { moment, app });
  post.mockResolvedValueOnce({ moment, app, reviewId: 'checked', apps: [{ urn: app }], gone: [] });
  expect(JSON.stringify(await restore(app))).toContain(app);
  expect(api.historyReviewId).toBe('checked');
});

it('rechecks a move against its source, destination and disk while allowing free space to change', async () => {
  const folder = '/storage';
  const review = { from: '/old/app-data', to: '/storage/app-data', disk: 'one', notes: [], free: 1024 };
  const post = vi.fn().mockResolvedValue(review);
  const api = fromPartial<AgentApi>({ post });
  const move = () => planOf('run_orbis_action', { action: 'app_data_move', body: { folder } }, api);
  const approved = await move();
  expect(post).toHaveBeenCalledExactlyOnceWith('/host-updates/app-data/check', {}, { folder });
  post.mockResolvedValueOnce({ ...review, free: 1000 });
  expect(await move()).toEqual(approved);
  post.mockResolvedValueOnce({ ...review, disk: 'two' });
  expect(await move()).not.toEqual(approved);
});

it('refuses raw credentials and private references outside the matching proof field', async () => {
  const api = fromPartial<AgentApi>({});
  const plan = (input: Record<string, unknown>) => planOf('run_orbis_action', input, api);
  await expect(plan({ action: 'change_password', body: { newPassword: 'raw-password' } })).rejects.toThrow();
  await expect(plan({ action: 'change_password', proof: { currentPassword: 'raw-password' } })).rejects.toThrow();
  await expect(plan({ action: 'update_custom_app', params: { urn: app }, body: { config: { password: 'raw-password' } } })).rejects.toThrow();
  await expect(plan({ action: 'cluster_address', body: { url: '{{secret:password}}' } })).rejects.toThrow();
});

it('still gives a LAN address if Docker hangs and separates pending ports', async () => {
  const app = { status: 'running', port: 8096, openPort: true, pendingRestart: false };
  const api = fromPartial<AgentApi>({
    call: async () => ({ userSettings: { internalIp: '10.1.1.8' } }),
    get: async (route: string) => {
      if (route === '/system/platform-access/apps' && !app.pendingRestart) return new Promise(() => {});
      return { installed: [{ app, info: { urn: 'test:store' }, metadata: {} }] };
    },
  });
  const run = () => agentTools.list_apps?.run({}, fromPartial({ api }));
  expect(await run()).toMatchObject([{ addresses: [{ url: 'http://10.1.1.8:8096/' }] }]);
  app.pendingRestart = true;
  expect(await run()).toMatchObject([{ addresses: [], configuredAddresses: [{ url: 'http://10.1.1.8:8096/' }] }]);
}, 4000);

it.each([
  ['skip_app_update', { app }],
  ['set_app_automatic_updates', { app, mode: 'shared time' }],
] as const)('detects an ignored %s write', async (name, input) => {
  const api = fromPartial<AgentApi>({
    get: async () => ({ app: { ignoredVersion: null }, metadata: { latestVersion: 2 }, rule: { mode: 'disabled' } }),
    patch: async () => ({}),
    put: async () => ({}),
  });
  expect(await agentTools[name]?.run(input, fromPartial({ api }))).toMatchObject({ verified: false });
});

it('pages long inventories by whole apps', async () => {
  const installed = Array.from({ length: 210 }, (_, index) => ({
    app: { status: 'running' },
    info: { urn: index + ':store', name: 'ア'.repeat(250) },
    metadata: {},
  }));
  const api = fromPartial<AgentApi>({ get: async () => ({ installed }), call: async () => ({}) });
  const seen: string[] = [];
  let cursor: number | null = 0;
  do {
    const page = (await agentTools.list_apps?.run({ cursor }, fromPartial({ api }))) as { apps: { app: string }[]; next: number | null };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(60000);
    seen.push(...page.apps.map((row) => row.app));
    cursor = page.next;
  } while (cursor);
  expect(seen).toEqual(installed.map((row) => row.info.urn));
});
