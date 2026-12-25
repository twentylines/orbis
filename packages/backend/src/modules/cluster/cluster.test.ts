import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { joinCluster } from './cluster.fixture';
import { ClusterStateService } from './cluster-state.service';
import { clusterOrigin, privateAddress, signedHeaders } from './cluster-transport';

describe('cluster pairing and authority', () => {
  let root: string;
  let config: ConfigurationService;
  let state: ClusterStateService;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-cluster-'));
    config = { get: (key: string) => (key === 'directories' ? { dataDir: root } : { localDomain: 'test.local' }) } as unknown as ConfigurationService;
    state = new ClusterStateService(config);
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const admin = { id: '9adb06f2-0745-4d08-83cc-409a599fef41', name: 'Admin', secret: '1'.repeat(64) };

  it('persists identity, keeps secrets private, and never returns them in the public view', async () => {
    const first = await state.describe();
    const again = await new ClusterStateService(config).describe();
    expect(again.localId).toBe(first.localId);
    const invitation = await state.invite(1);
    const file = path.join(root, 'state', 'cluster.json');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(file, 'utf8')).not.toContain(invitation.code);
    await joinCluster(state, admin);
    expect(JSON.stringify(await state.describe())).not.toContain('1'.repeat(64));
  });

  it('keeps a member in its cluster until it leaves', async () => {
    await joinCluster(state, admin);
    await expect(state.create('Another')).rejects.toThrow('Leave this cluster');
    await expect(state.invite(1)).rejects.toThrow('already belongs');
    await expect(new ClusterStateService(config).invite(1)).rejects.toThrow('already belongs');
  });

  it.each(['', '   ', 'x'.repeat(65), 'line\nbreak', 7])('refuses %j as a name and keeps the previous one', async (name) => {
    await state.create('Home');
    await expect(state.create(name)).rejects.toThrow('between 1 and 64');
    expect((await state.describe()).name).toBe('Home');
  });

  it('requires the selected admin signature and binds it to the complete command body', async () => {
    await joinCluster(state, admin);
    const body = { action: 'command', command: 'update-apps', payload: {} };
    const headers = signedHeaders(admin.id, admin.secret, JSON.stringify(body));
    await expect(state.authorize(headers, { ...body, command: 'apply-orbis' })).rejects.toThrow('signature');
    await expect(state.authorize({ ...headers, 'x-orbis-server': 'another' }, body)).rejects.toThrow('signature');
    await expect(state.authorize(signedHeaders(admin.id, admin.secret, JSON.stringify(body), String(Date.now() - 61_000)), body)).rejects.toThrow(
      'signature',
    );
    expect((await state.authorize(headers, body)).pairing).toMatch(/^[a-f0-9]{64}$/);
    await expect(state.authorize(headers, body)).rejects.toThrow('already been used');
    await expect(new ClusterStateService(config).authorize(headers, body)).rejects.toThrow('already been used');
    await state.leave();
    await expect(state.authorize(signedHeaders(admin.id, admin.secret, JSON.stringify(body)), body)).rejects.toThrow('signature');
  });

  it('keeps admin authority separate from member authority and refuses an orphaning cluster delete', async () => {
    await state.create('Home', 'Hades');
    await state.transaction((value) => {
      value.peers.push({ id: 'child', name: 'Atlas', secret: '2'.repeat(64), url: 'https://192.168.1.2', insecureLan: false });
    });
    await expect(state.leave()).rejects.toThrow('Remove paired servers');
    const publicState = await state.describe();
    expect(publicState.servers[0]?.role).toBe('admin');
    expect(JSON.stringify(publicState)).not.toContain('2'.repeat(64));
    await expect(state.authorize({}, {})).rejects.toThrow('signature');
  });
});

describe('cluster network target restrictions', () => {
  it.each(['10.0.0.2', '172.16.0.2', '172.31.255.1', '192.168.0.10', '100.64.0.1', '100.127.255.254', 'fd12::2'])(
    'permits private LAN or VPN address %s',
    (address) => expect(privateAddress(address)).toBe(true),
  );
  it.each([
    '127.0.0.1',
    '169.254.169.254',
    '8.8.8.8',
    '100.128.0.1',
    '172.32.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.0.10',
    'fe80::1',
    '0.0.0.0',
    'example.org',
  ])('refuses non-private or ambiguous target %s', (address) => expect(privateAddress(address)).toBe(false));
  it('requires deliberate LAN HTTP consent and rejects URL credentials, queries, fragments and paths', () => {
    expect(clusterOrigin('http://192.168.0.2', true).origin).toBe('http://192.168.0.2');
    expect(() => clusterOrigin('http://192.168.0.2')).toThrow('https://');
    for (const url of [
      'https://user:pass@192.168.0.2',
      'https://192.168.0.2/api',
      'https://192.168.0.2?token=x',
      'https://192.168.0.2#x',
      'file:///tmp/x',
    ]) {
      expect(() => clusterOrigin(url)).toThrow();
    }
  });
});
