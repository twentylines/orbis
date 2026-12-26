import timers from 'node:timers/promises';
import { PassThrough } from 'node:stream';
import { acquireBackupMaintenance } from '@/common/backup-maintenance';
import fs from 'node:fs/promises';
import files from 'node:fs';
import { DATA_DIR } from '@/common/constants';
import { AppTools } from '../assistant-apps';
import { Secrets } from '../assistant-secrets';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { it, expect, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { appFile } from '../assistant-files';
import { appRequest, endpoints, select } from '../assistant-network';

it('anchors reads and atomic writes to the installation and keeps the old owner, mode and bytes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-file-'));
  const dir = path.join(root, 'store/photos');
  const signal = AbortSignal.timeout(5000);
  const read = (file: string) => appFile(root, 'photos:store', file, 'read_app_file', signal);
  const write = (file: string, text = 'after') => appFile(root, 'photos:store', file, 'write_app_file', signal, text);
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'settings'), 'before', { mode: 0o640 });
    const before = await fs.stat(path.join(dir, 'settings'));
    const result = await write('settings');
    if (!('backup' in result) || !result.backup) throw Error('No backup');
    expect(await read(result.backup)).toMatchObject({ text: 'before' });
    expect(await read('settings')).toMatchObject({ text: 'after' });
    const after = await fs.stat(path.join(dir, 'settings'));
    expect(after.ino).not.toBe(before.ino);
    expect(after).toMatchObject({ mode: before.mode, uid: before.uid, gid: before.gid });
    await fs.writeFile(path.join(root, 'outside'), 'untouched');
    await fs.symlink(root, path.join(dir, 'link'));
    await fs.symlink(path.join(root, 'outside'), path.join(dir, 'file'));
    await fs.link(path.join(root, 'outside'), path.join(dir, 'hard'));
    for (const name of ['../../outside', '/outside', 'link/outside', 'file', 'hard', 'app.env', './app.env', 'folder//file']) {
      await expect(read(name)).rejects.toThrow();
      await expect(write(name)).rejects.toThrow();
    }
    expect(await fs.readFile(path.join(root, 'outside'), 'utf8')).toBe('untouched');
    await expect(write('big', 'a'.repeat(1048577))).rejects.toThrow();
    expect(await appFile(root, 'photos:store', '', 'list_app_files', signal)).toMatchObject({
      files: expect.arrayContaining([{ name: 'settings', folder: false }]),
    });
  } finally {
    await fs.rm(root, { recursive: true });
  }
});

it('only addresses labelled services on the installed project and shared network', async () => {
  const name = process.env.RUNTIPI_DOCKER_NETWORK || 'runtipi_tipi_main_network';
  const row = {
    Id: 'a'.repeat(64),
    Names: ['/photos-web'],
    Labels: {
      'runtipi.appurn': 'photos:store',
      'runtipi.managed': 'true',
      'com.docker.compose.project': 'photos_store',
      'com.docker.compose.service': 'web',
    },
    State: 'running',
    Ports: [
      { Type: 'tcp', PublicPort: 8080, PrivatePort: 80 },
      { Type: 'tcp', PublicPort: 53, PrivatePort: 53 },
    ],
    HostConfig: { NetworkMode: name },
    NetworkSettings: { Networks: { [name]: { IPAddress: '172.18.0.3' } } },
  };
  const docker = fromPartial<import('dockerode')>({
    listContainers: vi
      .fn()
      .mockResolvedValue([
        row,
        { ...row, Labels: { ...row.Labels, 'runtipi.appurn': 'another:store' } },
        { ...row, Labels: { 'runtipi.managed': 'true' } },
      ]),
  });
  const places = await endpoints(docker, 'photos:store', 8080, AbortSignal.timeout(500));
  expect(places).toHaveLength(1);
  row.Ports.reverse();
  expect(await endpoints(docker, 'photos:store', 8080, AbortSignal.timeout(500))).toEqual(places);
  expect(select(places, 'web')).toMatchObject({ ip: '172.18.0.3', main: 80 });
  expect(() => select(places, 'other')).toThrow();
  row.HostConfig.NetworkMode = 'host';
  expect((await endpoints(docker, 'photos:store', 8080, AbortSignal.timeout(500)))[0]?.ip).toBeUndefined();
});
it('never follows redirects, cannot change host, separates cookies and stops an open connection', async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.headers.cookie ?? '');
    if (req.url === '/wait') return;
    res.writeHead(302, { 'set-cookie': 'sid=private; HttpOnly', location: 'http://example.invalid/' }).end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const place = { id: 'container', ip: '127.0.0.1', service: 'main', name: 'main', ports: [port], running: true, wide: false };
  const cookies = new Map<string, string>();
  const send = (input: Record<string, unknown>, jar = cookies) => appRequest(place, input, jar, AbortSignal.timeout(300));
  try {
    for (const input of [
      { path: '//elsewhere/' },
      { path: 'http://elsewhere/' },
      { path: '/\\host' },
      { path: '/', headers: { Host: 'elsewhere' } },
      { path: '/', headers: { 'x-http-method-override': 'POST' } },
    ])
      await expect(send(input)).rejects.toThrow();
    expect(await send({ path: '/' })).toMatchObject({ status: 302, body: 'ok' });
    await send({ path: '/' });
    await send({ path: '/' }, new Map());
    expect(requests).toEqual(['', 'sid=private', '']);
    await expect(send({ path: '/wait' })).rejects.toThrow();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('honours a selective host hold for all app mutations and leaves reads available', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-held-'));
  const dir = path.join(root, 'store/photos');
  const app = 'photos:store';
  const apps = new AppTools(fromPartial({}), root, '');
  const api = fromPartial<import('../../agent-access/agent-api').AgentApi>({
    get: vi.fn().mockResolvedValue({ app: { id: 1 }, info: { urn: app } }),
  });
  const run = (tool: string) =>
    apps.run(tool, { app, path: 'settings', text: 'after', method: 'POST' }, api, new Secrets(), AbortSignal.timeout(5000));
  const hold = path.join(DATA_DIR, 'state/app-hold.json');
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'settings'), 'before');
    await files.promises.writeFile(hold, JSON.stringify({ app, until: Date.now() + 60000 }));
    for (const tool of ['write_app_file', 'run_in_app', 'app_request']) await expect(run(tool)).rejects.toThrow('backup');
    expect(await run('read_app_file')).toMatchObject({ text: 'before' });
    expect(await fs.readdir(dir)).toEqual(['settings']);
    await files.promises.unlink(hold);
    await run('write_app_file');
    expect(await run('read_app_file')).toMatchObject({ text: 'after' });
    expect(await files.promises.readdir(path.join(DATA_DIR, 'state/app-changes'))).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true });
  }
});

it.each(['list', 'inspect', 'create', 'start', 'stream', 'result', 'timeout'])(
  'cancels Docker at %s and releases maintenance and the app marker',
  async (stage) => {
    const app = 'photos:store';
    const stop = new AbortController();
    const api = fromPartial<import('../../agent-access/agent-api').AgentApi>({
      get: vi.fn().mockResolvedValue({ app: { id: 1 }, info: { urn: app } }),
    });
    const never = new Promise<never>(() => {});
    const wait = (step: string, signal: AbortSignal, result: unknown) => {
      if (stage === 'timeout' && step === 'start') return never;
      if (stage !== step) return Promise.resolve(result);
      expect(signal).toBeInstanceOf(AbortSignal);
      queueMicrotask(() => stop.abort());
      return never;
    };
    const row = {
      Id: 'a'.repeat(64),
      Names: ['/photos-web'],
      State: 'running',
      HostConfig: { NetworkMode: 'bridge' },
      Labels: { 'runtipi.appurn': app, 'runtipi.managed': 'true', 'com.docker.compose.project': 'photos_store' },
    };
    const stream = new PassThrough();
    const end = vi.spyOn(stream, 'end');
    stream.once('data', () => {
      if (stage === 'stream') stop.abort();
      else stream.end();
    });
    const job = {
      start: ({ abortSignal }: { abortSignal: AbortSignal }) => wait('start', abortSignal, stream),
      inspect: ({ abortSignal }: { abortSignal: AbortSignal }) => wait('result', abortSignal, { ExitCode: 0 }),
    };
    const docker = fromPartial<import('dockerode')>({
      listContainers: vi.fn().mockImplementation(({ abortSignal }) => wait('list', abortSignal, [row])),
      getContainer: vi.fn().mockReturnValue({
        inspect: ({ abortSignal }: { abortSignal: AbortSignal }) => wait('inspect', abortSignal, { HostConfig: {} }),
        exec: ({ abortSignal }: { abortSignal: AbortSignal }) => wait('create', abortSignal, job),
      }),
      modem: { demuxStream: vi.fn() },
    });
    const apps = new AppTools(docker, '', '');
    const input = { app, command: 'date', timeout: 1 };
    if (stage === 'inspect') await expect(apps.plan('run_in_app', input, api, stop.signal)).rejects.toThrow();
    else await expect(apps.run('run_in_app', input, api, new Secrets(), stop.signal)).rejects.toThrow(stage === 'timeout' ? 'timed out' : 'Stopped');
    expect(stop.signal.aborted).toBe(stage !== 'timeout');
    if (stage === 'stream') expect(end).toHaveBeenCalledWith('stop\n');
    const release = await acquireBackupMaintenance(AbortSignal.timeout(500));
    release();
    expect(files.existsSync(path.join(DATA_DIR, 'state/app-changes', app))).toBe(false);
  },
);

it('waits for startup inside one call and never replays an ambiguous write or a permanent refusal', async () => {
  const { whenReady } = await import('../assistant-network');
  const signal = AbortSignal.timeout(5000);
  const send = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error(), { code: 'ECONNREFUSED' }))
    .mockResolvedValueOnce({ status: 503 })
    .mockResolvedValue({ status: 200 });
  expect(await whenReady(send, signal, true)).toMatchObject({ status: 200 });
  expect(send).toHaveBeenCalledTimes(3);
  for (const status of [400, 401, 403, 404, 500, 503]) {
    const write = vi.fn().mockResolvedValue({ status });
    await whenReady(write, signal, false);
    expect(write).toHaveBeenCalledOnce();
  }
  const post = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error(), { code: 'ECONNREFUSED' }))
    .mockResolvedValue({ status: 201 });
  expect(await whenReady(post, signal, false)).toMatchObject({ status: 201 });
  expect(post).toHaveBeenCalledTimes(2);
  const lost = vi.fn().mockRejectedValue(Object.assign(new Error(), { code: 'ECONNRESET' }));
  await expect(whenReady(lost, signal, false)).rejects.toMatchObject({ code: 'ECONNRESET' });
  expect(lost).toHaveBeenCalledOnce();
});
it('bounds and cancels waits even if the app never becomes ready', async () => {
  const { whenReady } = await import('../assistant-network');
  const wait = vi.fn().mockResolvedValue({ status: 503 });
  const stop = new AbortController();
  const task = whenReady(wait, stop.signal, true);
  stop.abort();
  await expect(task).rejects.toThrow();
  const sleep = vi.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
  try {
    const reply = whenReady(wait, new AbortController().signal, true);

    expect(await reply).toEqual({ status: 503 });
    expect(wait.mock.calls.length).toBeLessThanOrEqual(13);
  } finally {
    sleep.mockRestore();
  }
});
