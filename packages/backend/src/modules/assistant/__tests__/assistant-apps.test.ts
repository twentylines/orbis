import fs from 'node:fs/promises';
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
    Ports: [{ Type: 'tcp', PublicPort: 8080, PrivatePort: 80 }],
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
