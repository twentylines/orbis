import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AppUrn } from '@runtipi/common/types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsService } from '../apps/apps.service';
import { DockerService } from './docker.service';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), read: vi.fn(), prepare: vi.fn() }));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: mocks.spawn }));
vi.mock('./app-volume-invocation', () => ({
  readEffectiveAppCompose: mocks.read,
  prepareFrozenUpdateInvocation: mocks.prepare,
}));
const urn = 'app:test' as AppUrn;
const migratedUrn = 'jellyfin:migrated' as AppUrn;
let root: string;
let service: DockerService;
let apps: ReturnType<typeof mock<AppsService>>;
let release: ReturnType<typeof vi.fn>;
let logger: ReturnType<typeof mock<LoggerService>>;
let child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };
const frozenArgs = ['--project-name', 'jellyfin_migrated', '--project-directory', '/project', '--file', '/proc/self/fd/3'];

const repairableMigratedCompose = () => ({
  name: 'jellyfin_migrated',
  services: {
    web: {
      labels: {
        'runtipi.appurn': migratedUrn,
        'runtipi.managed': 'true',
        'traefik.http.routers.jellyfin.rule': 'Host(`192.0.2.42:8080`)',
        'traefik.http.routers.jellyfin.tls.certresolver': 'myresolver',
      },
    },
  },
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('ORBIS_PARENT_ONLY_CANARY', 'excluded-from-app-interpolation');
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docker-volume-invocation-')));
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue({ dataDir: root } as never);
  const files = mock<AppFilesManager>();
  files.getAppEnv.mockResolvedValue({ path: '/app.env', content: '' });
  files.getUserEnv.mockResolvedValue({ path: '/user.env', content: 'SETTING=yes' });
  files.getGeneratedDockerComposeYaml.mockResolvedValue({ path: '/project/generated.yml', content: 'services: {}' });
  files.getUserComposeFile.mockResolvedValue({ path: '/user.yml', content: 'services: {}' });
  apps = mock<AppsService>();
  apps.getApp.mockResolvedValue({ app: { userConfigEnabled: true } } as never);
  logger = mock<LoggerService>();
  service = new DockerService(logger, config, files, apps);
  release = vi.fn().mockResolvedValue(undefined);
  mocks.read.mockImplementation(async () => repairableMigratedCompose());
  mocks.prepare.mockImplementation(async () => ({ args: [...frozenArgs], fd: 42, release }));
  child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  mocks.spawn.mockReturnValue(child);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('preserves Compose output across chunk, whitespace and UTF-8 boundaries without logging interpolated configuration', async () => {
  const run = service.composeApp(urn, 'config --format json');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  const text = '{"value":" a café b "}\n';
  const bytes = Buffer.from(text);
  const boundary = bytes.indexOf(Buffer.from('é')) + 1;
  child.stdout.emit('data', bytes.subarray(0, boundary));
  child.stdout.emit('data', bytes.subarray(boundary));
  child.stderr.emit('data', Buffer.from(' first warning\n'));
  child.stderr.emit('data', Buffer.from(' second warning\n'));
  child.emit('close', 0);
  await expect(run).resolves.toEqual({ success: true, stdout: text, stderr: ' first warning\n second warning\n' });
  expect(logger.debug).not.toHaveBeenCalled();
});

it('retains the complete Compose error across stderr chunks', async () => {
  const run = service.composeApp(urn, 'up --detach');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  child.stderr.emit('data', Buffer.from('first part\n'));
  child.stderr.emit('data', Buffer.from('last part\n'));
  child.emit('close', 2);
  await expect(run).rejects.toThrow('first part\nlast part');
});

it('releases the descriptor on spawn error and on nonzero exit', async () => {
  const first = service.composeApp(migratedUrn, 'up');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  child.emit('error', new Error('spawn failed'));
  await expect(first).rejects.toThrow('spawn failed');
  expect(release).toHaveBeenCalledTimes(1);
  const second = service.composeApp(migratedUrn, 'up');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
  child.stderr.emit('data', 'compose failed');
  child.emit('close', 1);
  await expect(second).rejects.toThrow('compose failed');
  expect(release).toHaveBeenCalledTimes(2);
});

it('terminates an aborted invocation and releases its descriptor after child exit', async () => {
  const abort = new AbortController();
  const run = service.composeApp(migratedUrn, 'up', { signal: abort.signal });
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  abort.abort(new Error('cancelled'));
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(release).not.toHaveBeenCalled();
  child.emit('close', null);
  await expect(run).rejects.toThrow('cancelled');
  expect(release).toHaveBeenCalledOnce();
});

it('keeps ordinary arguments and configured transport while excluding parent app values', async () => {
  vi.stubEnv('DOCKER_HOST', 'tcp://example.invalid:2376');
  const run = service.composeApp(urn, 'up --detach');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.spawn).toHaveBeenCalledWith(
    'docker-compose',
    [
      '--env-file',
      '/app.env',
      '--env-file',
      '/user.env',
      '--project-name',
      'app_test',
      '-f',
      '/project/generated.yml',
      '--file',
      '/user.yml',
      'up',
      '--detach',
    ],
    { env: expect.objectContaining({ DOCKER_HOST: 'tcp://example.invalid:2376' }) },
  );
  expect(mocks.spawn.mock.calls[0]?.[2].env).not.toHaveProperty('ORBIS_PARENT_ONLY_CANARY');
  child.emit('close', 0);
  await expect(run).resolves.toMatchObject({ success: true });
  expect(release).not.toHaveBeenCalled();
});

it.each([
  ['192.0.2.42:8080', 'myresolver', 'jellyfin:migrated', true],
  ['example.com', 'myresolver', 'jellyfin:migrated', true],
  ['tv.mydomain.net', 'myresolver', 'jellyfin:migrated', false],
  ['example.com', 'custom', 'jellyfin:migrated', false],
  ['example.com', 'myresolver', 'another:migrated', false],
])('repairs only the managed default certificate resolver (%s, %s, %s)', async (host, resolver, owner, repaired) => {
  const prefix = 'traefik.http.routers.jellyfin.';
  const labels: Record<string, string> = {
    'runtipi.appurn': owner,
    'runtipi.managed': 'true',
    [`${prefix}rule`]: `Host(\`${host}\`)`,
    [`${prefix}tls.certresolver`]: resolver,
    [`${prefix}middlewares`]: 'runtipi',
    'traefik.http.routers.custom.tls.certresolver': 'myresolver',
  };
  mocks.read.mockResolvedValue({ name: 'jellyfin_migrated', services: { web: { labels } } });
  const run = service.composeApp(migratedUrn, 'up --detach');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  child.emit('close', 0);
  await run;
  expect(mocks.prepare).toHaveBeenCalledTimes(repaired ? 1 : 0);
  expect(labels[`${prefix}tls.certresolver`]).toBe(repaired ? undefined : resolver);
  expect(labels[`${prefix}tls`]).toBe(repaired ? 'true' : undefined);
  expect(labels[`${prefix}middlewares`]).toBe('runtipi');
  expect(labels['traefik.http.routers.custom.tls.certresolver']).toBe('myresolver');
});

it.each(['Host(`192.168.0.10:8091`) && PathPrefix(`/`)', 'Host(`sub.example.com`)', 'Host(`jellyfin.internal`)'])(
  'strips myresolver from compound and private rules (%s)',
  async (rule) => {
    const labels: Record<string, string> = {
      'runtipi.appurn': migratedUrn,
      'runtipi.managed': 'true',
      'traefik.http.routers.jellyfin-public.rule': rule,
      'traefik.http.routers.jellyfin-public.tls.certresolver': 'myresolver',
    };
    mocks.read.mockResolvedValue({ name: 'jellyfin_migrated', services: { web: { labels } } });
    const run = service.composeApp(migratedUrn, 'up --detach');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    child.emit('close', 0);
    await run;
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(labels['traefik.http.routers.jellyfin-public.tls.certresolver']).toBeUndefined();
    expect(labels['traefik.http.routers.jellyfin-public.tls']).toBe('true');
  },
);

it('strips myresolver from a non-migrated app when a custom compose override targets an IP:port', async () => {
  const files = Reflect.get(service, 'appFilesManager') as ReturnType<typeof mock<AppFilesManager>>;
  files.getUserComposeFile.mockResolvedValue({
    path: '/user.yml',
    content: 'services:\n  web:\n    labels:\n      traefik.http.routers.app.tls.certresolver: myresolver\n',
  });
  const labels: Record<string, string> = {
    'runtipi.appurn': urn,
    'runtipi.managed': 'true',
    'traefik.http.routers.app.rule': 'Host(`192.168.0.10:8091`)',
    'traefik.http.routers.app.tls.certresolver': 'myresolver',
  };
  mocks.read.mockResolvedValue({ name: 'app_test', services: { web: { labels } } });
  const run = service.composeApp(urn, 'up --detach');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  child.emit('close', 0);
  await run;
  expect(mocks.prepare).toHaveBeenCalledTimes(1);
  expect(labels['traefik.http.routers.app.tls.certresolver']).toBeUndefined();
  expect(labels['traefik.http.routers.app.tls']).toBe('true');
});

it.each(['Host(`tv.mydomain.net`, `192.0.2.1:8091`)', 'Host("tv.mydomain.net") || Host(`home.lan`)'])(
  'keeps public certificates on mixed rules (%s)',
  async (rule) => {
    const { services } = repairableMigratedCompose();
    const labels = services.web.labels;
    labels['traefik.http.routers.jellyfin.rule'] = rule;
    mocks.read.mockResolvedValue({ name: 'jellyfin_migrated', services });
    const run = service.composeApp(migratedUrn, 'up');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    child.emit('close', 0);
    await run;
    expect(labels).toMatchObject({
      'traefik.http.routers.jellyfin.rule': rule,
      'traefik.http.routers.jellyfin.tls.certresolver': 'myresolver',
      'traefik.http.routers.jellyfin.tls.domains[0].main': 'tv.mydomain.net',
    });
  },
);

it('shares the port check and lets Compose start when the optional configuration read fails', async () => {
  vi.stubEnv('ORBIS_HOST_SOCKET', '/missing');
  const files = Reflect.get(service, 'appFilesManager') as ReturnType<typeof mock<AppFilesManager>>;
  files.getUserComposeFile.mockResolvedValue({ path: '/user.yml', content: 'traefik.http.routers.app.tls.certresolver: myresolver' });
  mocks.read.mockRejectedValueOnce(new Error('timeout'));
  const run = service.composeApp(urn, 'up');
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  child.emit('close', 0);
  await run;
  expect(mocks.read).toHaveBeenCalledOnce();
  expect(mocks.prepare).not.toHaveBeenCalled();
});
