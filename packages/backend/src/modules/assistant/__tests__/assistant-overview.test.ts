import { fromPartial } from '@total-typescript/shoehorn';
import { of } from 'rxjs';
import { expect, it } from 'vitest';
import { AssistantOverview } from '../assistant-overview';

it('projects a bounded, account-specific summary from existing dashboard reads', () => {
  const overview = new AssistantOverview(fromPartial({ get: () => ({ internalIp: '10.0.0.7', port: 80 }) } as never));
  const record = (path: string, value: unknown) => {
    const request = { method: 'GET', path: '/api/' + path, authMethod: 'session', user: { operator: true, id: 1 } };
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
  overview.clear();
  expect(overview.read(1)).not.toHaveProperty('apps');
});
