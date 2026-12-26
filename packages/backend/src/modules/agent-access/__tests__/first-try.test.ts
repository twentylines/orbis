import { deskWorld, app as exampleApp } from './desk-world';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentApi } from '../agent-api';
import { type Agent, McpService } from '../mcp.service';

const agent: Agent = { userId: 3, access: 'full', rights: [], name: 'Test', port: 1 };
afterEach(() => vi.restoreAllMocks());

function conversation() {
  const mcp = new McpService(fromPartial({}), fromPartial({ getTranslation: async () => ({}) }), fromPartial({ info: vi.fn(), error: vi.fn() }));
  const installed = ['Jellyfin', 'Immich', 'Paperless'].map((name, i) => ({
    app: {
      id: i + 1,
      createdAt: 1,
      status: i === 2 ? 'stopped' : 'running',
      version: 1,
      openPort: true,
      port: 8096 + i,
      exposedLocal: true,
      config: { LOGIN: 'private-text', TZ: 'UTC' },
      pendingRestart: false,
    },
    info: {
      urn: `${name.toLowerCase()}:store`,
      name,
      version: '1.0',
      port: 8096 + i,
      url_suffix: i === 0 ? '/web' : '/',
      dynamic_config: true,
      form_fields: [
        { env_variable: 'LOGIN', type: 'password' },
        { env_variable: 'TZ', type: 'text' },
      ],
    },
    metadata: { latestVersion: i === 1 ? 2 : 1, latestDockerVersion: '2.0', localSubdomain: name.toLowerCase() },
  }));
  const settings = { internalIp: '10.0.0.8', localDomain: 'orbis.lan', sslPort: 8443, port: 80, domain: 'home.example.org' };
  const links = [{ id: 7, title: 'News', url: 'https://news.test/private/feed', description: 'Local' }];
  const reads: Record<string, unknown> = {
    '/api/apps/installed': { installed },
    '/api/app-context': { userSettings: settings },
    '/api/system/build': { version: 'v1.0.0' },
    '/api/system/orbis-release': { tag: 'v1.1.0', imageManifestUrl: 'https://release.test/manifest' },
    '/api/system/platform-access': { state: 'connected', dashboard: 'ready', dashboardUrl: 'https://studio.lab.ts.net/' },
    '/api/system/platform-access/apps': { apps: { 'immich:store': { state: 'ready', url: 'https://studio.lab.ts.net:21043/' } } },
    '/api/tasks': {
      tasks: [
        {
          id: 'failed-task',
          appUrn: 'paperless:store',
          createdAt: '2025-01-01T00:00:00Z',
          action: 'start',
          status: 'failed',
          error: 'Not enough disk space',
        },
      ],
    },
    '/api/auth/sign-in': { accounts: [{ username: 'operator-one', operator: true, totpEnabled: true }], guestDashboard: false },
    '/api/links': { links },
  };
  for (const app of installed) reads[`/api/apps/${app.info.urn}`] = app;
  const writes = vi.fn();
  vi.spyOn(AgentApi.prototype, 'call').mockImplementation(async (method, path, body) => {
    if (method === 'GET') return structuredClone(reads[path] ?? {});
    writes(method, path, body);
    if (installed[0] && path === '/api/app-lifecycle/jellyfin:store/update-config')
      Object.assign(installed[0].app, { port: (body as { port: number }).port, pendingRestart: true });
    if (links[0] && path === '/api/links/7') Object.assign(links[0], body);
    return { requestId: 'task-532' };
  });
  const ask = async (tool: string, input: Record<string, unknown> = {}) => {
    const result = await mcp.run(tool, input, agent);
    const text = result.content[0]?.text ?? '';
    expect(result.isError, text).toBeUndefined();
    expect(text).not.toContain('private-text');
    return text;
  };
  const action = async (search: string, name: string, body?: Record<string, unknown>) => {
    const list = JSON.parse(await ask('list_orbis_actions', { search }));
    const found = list.find((item: { action: string }) => item.action === name);
    expect(found, search).toBeDefined();
    return ask('run_orbis_action', { action: found.action, body, ...(found.confirmationRequired && { confirmation: found.action }) });
  };
  return { mcp, writes, ask, action };
}

it.each([
  ["what's the address of Jellyfin", 'list_apps', { search: 'jellyfin' }, ['http://10.0.0.8:8096/web', 'https://jellyfin.orbis.lan:8443/web']],
  ["what's my server's IP", 'get_server', {}, ['10.0.0.8', 'https://home.example.org:8443', 'https://studio.lab.ts.net/']],
  ['how do I reach Immich from outside', 'list_apps', { search: 'immich' }, ['https://studio.lab.ts.net:21043/', 'same tailnet', '"reachable":true']],
  ['which apps are stopped and why', 'list_apps', {}, ['Paperless', 'stopped', 'Not enough disk space', 'cause is unknown']],
  ['turn on HTTPS', 'get_server', {}, ['https://orbis.lan:8443', 'private DNS', 'certificate', 'no separate switch']],
] as const)('%s', async (_, tool, input, expected) => {
  const { ask } = conversation();
  const answer = await ask(tool, input);
  for (const text of expected) expect(answer).toContain(text);
});
it('is Tailscale on', async () => {
  const { ask } = conversation();
  const answer = await ask('get_server', {});
  for (const text of ['"tailscale":', 'Installed and connected.', '"dashboard":"https://studio.lab.ts.net/"']) expect(answer).toContain(text);
});
it('is there an update', async () => {
  const { action } = conversation();
  const answer = await action('is there an update', 'tool.get_updates');
  for (const text of ['v1.0.0', 'v1.1.0', '"orbisUpdateAvailable":true', 'Immich', '2.0']) expect(answer).toContain(text);
});
it('who can sign in', async () => {
  const { action } = conversation();
  const answer = await action('who can sign in', 'sign_in');
  expect(answer).toContain('operator-one');
  expect(answer).toContain('"totpEnabled":true');
});
it('change the port of Jellyfin, then undo in one call', async () => {
  const { action, writes, ask } = conversation();
  const saved = JSON.parse(await action('change port', 'tool.change_app_settings', { app: 'jellyfin:store', settings: { port: 9080 } }));
  expect(saved).toMatchObject({ verified: true, pendingRestart: true, current: { port: 9080 } });
  expect(writes).toHaveBeenCalledWith(
    'PATCH',
    '/api/app-lifecycle/jellyfin:store/update-config',
    expect.objectContaining({ LOGIN: 'private-text', TZ: 'UTC' }),
  );
  const undo = JSON.parse(await ask(saved.undo.tool, saved.undo.arguments));
  expect(undo.current.port).toBe(8096);
});
it('back up Immich now', async () => {
  const { action, writes } = conversation();
  const text = await action('backup', 'tool.back_up_app', { app: 'immich:store' });
  expect(text).toContain('task-532');
  expect(text).toContain('get_task');
  expect(writes).toHaveBeenCalledWith('POST', '/api/backups/immich:store/backup', {});
});
it('refuses invalid settings before asking and never assumes a successful save', async () => {
  const { ask, mcp, writes } = conversation();
  const suggest = vi.fn();
  for (const settings of [{ port: 66000 }, { port: 1234.5 }, { openPort: 'false' }, { LOGIN: 'private-text\nextra' }]) {
    const answer = await mcp.run('change_app_settings', { app: 'jellyfin:store', settings }, { ...agent, person: { used: vi.fn(), suggest } });
    expect(answer.isError).toBe(true);
    expect(answer.content[0]?.text).not.toContain('private-text');
  }
  expect(suggest).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
  const unchanged = await ask('change_app_settings', { app: 'jellyfin:store', settings: { port: 8096 } });
  expect(unchanged).toContain('Nothing changed');
  expect(writes).not.toHaveBeenCalled();
  const result = JSON.parse(await ask('change_app_settings', { app: 'immich:store', settings: { port: 9090 } }));
  expect(result).toMatchObject({ verified: false, current: { port: 8097 } });
  expect(result.undo).toBeUndefined();
});
it('restores a link title without revealing its private address', async () => {
  const { ask } = conversation();
  const result = await ask('save_link', { id: 7, title: 'Headlines' });
  expect(result).not.toContain('/private/feed');
  const { undo } = JSON.parse(result);
  expect(undo.arguments).toEqual({ id: 7, title: 'News' });
  expect(await ask(undo.tool, undo.arguments)).toContain('News');
});
it.each(['address', 'ip', 'url', 'link'])('finds the real address tools by %s without access to changes', async (search) => {
  const { mcp } = conversation();
  const result = await mcp.run('list_orbis_actions', { search }, { ...agent, access: 'view' });
  const text = result.content[0]?.text;
  expect(text).toContain('tool.get_server');
  expect(text).toContain('tool.get_app');
  expect(text).not.toContain('set_server_settings');
});

it("tell me what's taking up space", async () => {
  const socket = await import('../../system/host-socket');
  const report = {
    partial: true,
    disks: [
      {
        mount: '/',
        filesystem: 'btrfs',
        usedBytes: 844000000000,
        accountedBytes: 44000000000,
        unaccounted: 800000000000,
        folders: [{ folder: '/var/lib/docker', depth: 3, bytes: 41000000000 }],
        categories: [{ name: 'Docker volumes', bytes: 39000000000 }],
        reasons: ['Btrfs snapshots may retain blocks.'],
      },
    ],
  };
  const host = vi.spyOn(socket, 'readHostSocket').mockImplementation(async (_socket, _endpoint, parse) => parse(report) as never);
  const { ask, action } = conversation();
  const text = await action('disk use', 'tool.disk_use');
  expect(JSON.parse(text)).toEqual(report);
  expect(host).toHaveBeenCalledWith(process.env.ORBIS_HOST_SOCKET, '/v1/disk-use', expect.any(Function), expect.any(Function), {});
  await ask('disk_use', { folder: '/var/lib/docker', depth: 2 });
  expect(host.mock.calls[1]?.[4]).toEqual({ folder: '/var/lib/docker', depth: 2 });
  const denied = await conversation().mcp.run('disk_use', { folder: '/var/../etc' }, agent);
  expect(denied.isError).toBe(true);
  expect(host).toHaveBeenCalledTimes(2);
});

it('uses the independent Orbis schedule without moving the daily app update time', async () => {
  const { ask } = conversation();
  const automatic = {
    revision: 9,
    settings: { orbis: { mode: 'idle', enabled: true }, schedule: { time: '03:00', timezone: 'UTC' } },
    orbisSchedule: { time: '04:00' },
  };
  const sent = vi.fn();
  vi.mocked(AgentApi.prototype.call).mockImplementation(async (method, path, body) => {
    expect(path).toBe('/api/host-updates/automatic');
    if (method === 'PUT') {
      sent(body);
      const { orbisSchedule, orbis, schedule } = body as {
        orbisSchedule: { time: string };
        orbis: typeof automatic.settings.orbis;
        schedule: typeof automatic.settings.schedule;
      };
      automatic.orbisSchedule = orbisSchedule;
      automatic.settings = { orbis, schedule };
    }
    return structuredClone(automatic);
  });
  const result = JSON.parse(await ask('set_automatic_updates', { orbis_time: '17:22', orbis_mode: 'scheduled' }));
  expect(sent).toHaveBeenCalledWith({
    expectedRevision: 9,
    orbis: { mode: 'scheduled', enabled: true },
    orbisSchedule: { time: '17:22' },
    schedule: { time: '03:00', timezone: 'UTC' },
  });
  expect(result).toMatchObject({ verified: true, current: { orbis_time: '17:22', orbis_mode: 'scheduled' } });
});

it('refuses a missing private proof, invalid daily rule and unconfirmed preview channel before review', async () => {
  const { mcp, writes } = conversation();
  const suggest = vi.fn();
  for (const input of [
    { action: 'change_username', body: { newUsername: 'alice' } },
    { action: 'save_app_schedule', params: { urn: 'immich:store' }, body: { mode: 'custom', time: '29:11' } },
    { action: 'change_channel', body: { channel: 'nightly', revision: 'initial' } },
  ]) {
    const answer = await mcp.run('run_orbis_action', input, {
      ...agent,
      dashboard: { sessionId: 'test', privateLan: true },
      person: { used: vi.fn(), suggest },
    });
    expect(answer.isError).toBe(true);
  }
  expect(suggest).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
});

it('returns an undo for a verified store change and keeps hidden values out of override results', async () => {
  const { ask } = conversation();
  const store = { slug: 'store', name: 'Media', enabled: true };
  const overrides = { dockerCompose: null, appEnv: 'PASSWORD=fixture-hidden\nTZ=UTC', isEnabled: true };
  vi.mocked(AgentApi.prototype.call).mockImplementation(async (method, path, body) => {
    if (method === 'PATCH') Object.assign(store, body);
    if (method === 'PUT') Object.assign(overrides, body);
    if (path === '/api/marketplace/all') return { appStores: [{ ...store }] };
    if (method === 'GET') return { ...overrides };
    return { success: true };
  });
  agent.rights = ['app-operations'];
  try {
    const change = JSON.parse(await ask('change_app_store', { store: 'store', enabled: false }));
    expect(change.verified).toBe(true);
    expect(JSON.parse(await ask(change.undo.tool, change.undo.arguments)).current).toEqual({ enabled: true });
    const edited = await ask('set_app_overrides', { app: 'jellyfin:store', env: 'PASSWORD=[hidden]\nTZ=Europe/London' });
    expect(edited).not.toContain('fixture-hidden');
    expect(overrides.appEnv).toBe('PASSWORD=fixture-hidden\nTZ=Europe/London');
    expect(JSON.parse(edited).verified).toBe(true);
  } finally {
    agent.rights = [];
  }
});

it.each([
  ['start Paperless', 'start', 'Paperless'],
  ['stop Jellyfin', 'stop', 'Jellyfin'],
] as const)('%s', async (_, action, app) => {
  const { ask, writes } = conversation();
  expect(await ask('control_app', { action, app })).toContain('task-532');
  expect(writes).toHaveBeenCalledExactlyOnceWith('POST', `/api/app-lifecycle/${app.toLowerCase()}:store/${action}`, {});
});
it('open Jellyfin', async () => {
  const { ask } = conversation();
  expect(await ask('open_app', { app: 'Jellyfin' })).toContain('http://10.0.0.8:8096/web');
});
it('pin Jellyfin to Home, then unpin Jellyfin from Home', async () => {
  const desk = await deskWorld();
  try {
    for (const action of ['pin', 'unpin']) {
      const result = await desk.use('change_home', { [action]: 'Jellyfin' });
      expect(result).toMatchObject({ verified: true, changed: true });
      expect(JSON.stringify(result.now)).toContain(action === 'pin' ? 'Jellyfin' : 'Apps on Home: None');
      expect((await desk.preferences.read(1)).workspace?.pinnedApps ?? []).toEqual(action === 'pin' ? ['jellyfin:orbis'] : []);
    }
    desk.world.installed.push(exampleApp('jellyfin:second', 'Jellyfin', 95));
    await expect(desk.use('change_home', { pin: 'Jellyfin' })).rejects.toThrow('can mean');
  } finally {
    await desk.clean();
  }
});

it.each(['what is on my disk', 'what takes up space', 'how full is it'])(
  'finds disk_use for %s even on a Host without folder measurements',
  async (search) => {
    const socket = await import('../../system/host-socket');
    vi.spyOn(socket, 'readHostSocket').mockImplementation(async (_socket, _endpoint, _parse, unavailable) => unavailable('older') as never);
    const { action } = conversation();
    expect(JSON.parse(await action(search, 'tool.disk_use'))).toMatchObject({
      partial: true,
      reason: 'Update the Orbis Host for a folder breakdown.',
    });
  },
);

it('limits the hardware reply to labels and sizes, and tolerates an older Host', async () => {
  const socket = await import('../../system/host-socket');
  const read = vi
    .spyOn(socket, 'readHostSocket')
    .mockImplementation(
      async (_path, _endpoint, parse) =>
        parse({ model: 'PC', uuid: 'private-marker', drives: [{ kind: 'SSD', name: 'Disk', sizeBytes: 800, serial: 'private-marker' }] }) as never,
    );
  const { ask } = conversation();
  const result = await ask('get_server', { show: ['hardware'] });
  expect(JSON.stringify(result)).toContain('SSD');
  expect(JSON.stringify(result)).not.toContain('private-marker');
  read.mockImplementation(async (_path, _endpoint, _parse, unavailable) => unavailable('older') as never);
  expect(JSON.stringify(await ask('get_server', { show: ['hardware'] }))).not.toContain('SSD');
});

it('prepares a local install in one assistant search and never returns saved settings', async () => {
  const { mcp } = conversation();
  const person = { used: vi.fn(), suggest: vi.fn(), countRead: vi.fn() };
  const caller = { ...agent, person };
  const options = { search: 'Immich', prepare: true };
  const get = vi.spyOn(AgentApi.prototype, 'get');
  const apps = { data: [{ urn: 'immich:store', name: 'Immich' }], total: 1 };
  const info = { urn: 'immich:store', port: 2283, form_fields: [{ env_variable: 'ADMIN', type: 'password', default: 'private-text' }] };
  const metadata = { repository: 'lab:main' };
  expect((await mcp.run('search_apps', options, agent)).isError).toBe(true);
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce(apps).mockResolvedValueOnce({ info, metadata, app: null });
  const reply = await mcp.run('search_apps', options, caller);
  expect(reply.isError).toBeUndefined();
  const text = reply.content[0]?.text ?? '';
  expect(JSON.parse(text)).toMatchObject({
    apps: [{ app: 'immich:store', installed: false }],
    install: {
      app: 'immich:store',
      repository: 'lab:main',
      defaultPort: 2283,
      fields: [{ env_variable: 'ADMIN' }],
      setup: expect.stringContaining('password:ref'),
    },
  });
  expect(text).not.toContain('private-text');
  expect(person.countRead).toHaveBeenCalledTimes(2);
  get.mockResolvedValueOnce(apps).mockResolvedValueOnce({ info, metadata, app: { status: 'running', config: { ADMIN: 'private-text' } } });
  const installed = (await mcp.run('search_apps', options, caller)).content[0]?.text ?? '';
  expect(JSON.parse(installed)).toMatchObject({ apps: [{ installed: true }] });
  expect(installed).not.toMatch(/private-text|repository/);
  expect(person.suggest).not.toHaveBeenCalled();
});
