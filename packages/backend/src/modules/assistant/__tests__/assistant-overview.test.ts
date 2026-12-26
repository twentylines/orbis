import { AssistantRunner } from '../assistant-runner';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';
import { fromPartial } from '@total-typescript/shoehorn';
import { of, Subject } from 'rxjs';
import { expect, it, vi } from 'vitest';
import { AssistantOverview } from '../assistant-overview';

it('projects a bounded, account-specific summary from existing dashboard reads', () => {
  const overview = new AssistantOverview(fromPartial({ get: () => ({ internalIp: '10.0.0.7', port: 80 }) } as never));
  const record = (path: string, value: unknown, method = 'GET', agent?: object) => {
    const request = { method, agent, path: '/api/' + path, authMethod: 'session', user: { operator: true, id: 1 } };
    overview
      .intercept(fromPartial({ switchToHttp: () => fromPartial({ getRequest: () => request as never }) }), { handle: () => of(value) })
      .subscribe();
  };
  record('apps/installed', {
    installed: Array.from({ length: 75 }, (_, n) => ({
      app: { status: 'running', port: 9000 + n, version: 1, config: { LOGIN: 'raw' } },
      info: { urn: 'demo' + n + ':store' },
      metadata: { latestVersion: 2 },
    })),
  });
  record('tasks', { tasks: [{ id: 'a', appUrn: 'demo:store', action: 'backup', status: 'failed', error: 'raw' }] });
  record('desktop-preferences', { preset: 'graphite', wallpaper: 'raw' });
  record('system/orbis-release', { tag: 'v1.2.3', imageManifestUrl: 'https://example.org/manifest', body: 'raw' });
  record('system-backups', {
    jobs: [
      { status: 'succeeded', createdAt: 10 },
      { status: 'succeeded', createdAt: 9 },
      { status: 'failed', createdAt: 12 },
    ],
  });
  record('system/load', { diskStatus: 'current', diskSize: 40, percentUsed: 18, memoryTotal: 8, percentUsedMemory: 34, private: 'raw' });
  record('system/platform-access', { state: 'connected', dashboard: 'ready', dashboardUrl: 'https://me:raw@node.test/?key=raw' });
  record('apps/installed', { installed: [] }, 'GET', { name: 'Assistant' });
  const snapshot = overview.snapshot(1) ?? '';
  expect(Buffer.byteLength(snapshot)).toBeLessThanOrEqual(1800);
  expect(snapshot).not.toMatch(/raw|demo12|observedAt/);
  expect(JSON.parse(snapshot)).toMatchObject({
    moreApps: true,
    load: { diskGiB: 40, memoryGiB: 8 },
    tailscale: 'connected',
    warnings: [['demo:store', 'backup', 'failed']],
  });
  expect(snapshot).toContain('http://10.0.0.7:9000/');
  expect(overview.snapshot(2)).not.toMatch(/demo0|warnings|diskGiB/);
  record('system/load', { diskStatus: 'refreshing', diskSize: 40 });
  expect(overview.snapshot(1)).not.toContain('diskGiB');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000);
  try {
    expect(overview.snapshot(1)).not.toMatch(/demo0|warnings|diskGiB|connected/);
    expect(overview.read(1)).toHaveProperty('apps');
  } finally {
    clock.mockRestore();
  }
  const result = JSON.stringify(overview.read(1));
  expect(result).toContain('http://10.0.0.7:9000/');
  expect(result).toContain('graphite');
  expect(result).toContain('v1.2.3');
  expect(result).toContain('failed');
  expect(result).toContain('update');
  expect(result).not.toMatch(/raw|demo30/);
  expect(Buffer.byteLength(result)).toBeLessThan(4600);
  expect(overview.read(1)).toMatchObject({ moreApps: true, lastSuccessfulServerBackup: 10 });
  expect(overview.read(2)).not.toHaveProperty('apps');
  record('tasks/attention', { keys: ['a:failed:0'] });
  expect(overview.read(1)).toMatchObject({ warnings: [] });
  record('system/orbis-release', null);
  expect(JSON.stringify(overview.read(1))).not.toContain('v1.2.3');
  record('desktop-preferences', {
    preset: 'graphite',
    wallpaperMode: 'custom',
    wallpaperPreset: 'ocean',
    workspace: {
      order: ['applications', 'activity', 'storage', 'attention'],
      hidden: ['activity', 'storage', 'attention'],
      pinnedApps: ['demo1:store'],
    },
  });
  record('widgets/places', { places: { home: { widgets: [{ key: 'abcdefgh', widget: 'clock', size: 'small' }] } } });
  record('system-backups/history', {
    available: true,
    place: { state: 'ready' },
    zone: { name: 'Europe/Berlin', offsetMinutes: 60 },
    next: null,
    moments: [{ id: 'one', at: Date.parse('2026-12-22T01:00:00Z'), apps: [] }],
  });
  expect(overview.read(1)).toMatchObject({
    look: { preset: 'graphite', wallpaper: 'ocean' },
    home: { tiles: ['Applications', 'clock small'], apps: ['demo1:store'] },
    memoryLane: { last: 'tue 2026-12-22 02:00', next: 'none, the schedule is off' },
  });
  expect(Buffer.byteLength(JSON.stringify(overview.read(1)))).toBeLessThan(4600);
  expect(overview.read(1)).toMatchObject({ observedAt: { '/apps/installed': expect.any(Number) } });
  record('app-lifecycle/demo:store/stop', {}, 'POST');
  expect(overview.read(1)).not.toHaveProperty('apps');
  overview.clear();
  expect(overview.read(1)).not.toHaveProperty('apps');
});

it('keeps verification when the preview cannot fit a result', async () => {
  const text = JSON.stringify({ rows: Array(500).fill({ label: 'ア'.repeat(24) }), verified: false });
  const runner = new AssistantRunner(
    fromPartial({ run: async () => ({ content: [{ type: 'text' as const, text }] }) }),
    fromPartial({}),
    fromPartial({}),
    () => fromPartial({}),
  );
  const action = fromPartial<AssistantAction>({});
  await runner.start(
    1,
    3000,
    action,
    fromPartial({ tool: 'set_app_overrides', input: {}, plan: { effects: [], targets: [] } }),
    fromPartial({}),
    new AbortController().signal,
    async () => true,
  );
  expect(action.state).toBe('unsure');
  expect(Buffer.byteLength(action.result ?? '')).toBeLessThanOrEqual(4000);
  expect(JSON.parse(action.result ?? '')).toMatchObject({ verified: false, truncated: true });
});

it('drops a reading that began before a change', () => {
  const overview = new AssistantOverview(fromPartial({ get: () => ({ internalIp: '10.0.0.7', port: 80 }) } as never));
  const ask = (method: string, path: string) => {
    const answer = new Subject<unknown>();
    const request = { method, path: `/api/${path}`, authMethod: 'session', user: { operator: true, id: 1 } };
    overview
      .intercept(fromPartial({ switchToHttp: () => fromPartial({ getRequest: () => request as never }) }), { handle: () => answer })
      .subscribe();
    return answer;
  };
  const early = ask('GET', 'system/load');
  ask('POST', 'app-lifecycle/photos/stop').next({});
  early.next({ diskStatus: 'current', diskSize: 40, percentUsed: 18 });
  expect(overview.snapshot(1)).not.toContain('diskGiB');
  ask('GET', 'system/load').next({ diskStatus: 'current', diskSize: 41, percentUsed: 18 });
  expect(overview.snapshot(1)).toContain('41');
});
