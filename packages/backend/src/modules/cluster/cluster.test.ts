import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { outbound } from './cluster-wire';
import { joinCluster } from './cluster.fixture';
import { ClusterStateService } from './cluster-state.service';
import { clusterOrigin, privateAddress } from './cluster-transport';

describe('cluster pairing and authority', () => {
  let root: string;
  let config: ConfigurationService;
  let state: ClusterStateService;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-cluster-'));
    config = {
      get: (key: string) => (key === 'directories' ? { dataDir: root } : { internalIp: '192.168.1.70', port: 8080, localDomain: 'orbis.lan' }),
    } as unknown as ConfigurationService;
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
    const file = path.join(root, 'state', 'cluster.json');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await joinCluster(state, admin);
    expect(JSON.stringify(await state.describe())).not.toContain('1'.repeat(64));
  });

  it('keeps a member in its cluster until it leaves', async () => {
    await joinCluster(state, admin);
    await expect(state.create('Another')).rejects.toThrow('Leave this cluster');
  });

  it.each(['', '   ', 'x'.repeat(65), 'line\nbreak', 7])('refuses %j as a name and keeps the previous one', async (name) => {
    await state.create('Home');
    await expect(state.create(name)).rejects.toThrow('between 1 and 64');
    expect((await state.describe()).name).toBe('Home');
  });

  it('authenticates both directions, takes requests in any order but never twice, and learns addresses only from verified requests', async () => {
    await joinCluster(state, admin);
    const local = (await state.read()).id;
    const endpoint = '/api/cluster/peer';
    const address = 'http://192.168.1.20:8080';
    const send = (seq: number, url = address) =>
      outbound(endpoint, admin.id, local, admin.secret, seq, url, { action: 'command', command: 'private-command' });
    const first = send(1);
    const second = send(2);
    const handle = async () => ({ answer: 'private-answer' });
    const packet = second.packet;
    expect(JSON.stringify(packet)).not.toMatch(/private-command|192.168|command/);
    for (const change of [
      { seq: 3 },
      { nonce: 'a'.repeat(48) },
      { time: packet.time - 1 },
      { extra: 1 },
      { data: `${packet.data}!` },
      { from: local },
      { to: admin.id },
    ])
      await expect(state.receive(endpoint, { ...packet, ...change }, handle)).rejects.toThrow();
    await expect(state.receive('/api/cluster/settings-sync/peer', packet, handle)).rejects.toThrow();
    expect((await state.read()).peers).toHaveLength(0);
    const reply = await state.receive(endpoint, packet, handle);
    expect(JSON.stringify(reply)).not.toContain('private-answer');
    for (const bad of [packet, { data: packet.data }, { ...reply, data: `${reply.data}!` }, { ...reply, extra: 1 }])
      expect(() => second.read(bad)).toThrow();
    expect(second.read(reply)).toEqual({ address: 'http://192.168.1.70:8080', status: 200, answer: await handle() });
    expect(() => second.read(reply)).toThrow();
    expect(() => first.read(reply)).toThrow();
    expect((await state.read()).peers[0]?.url).toBe(address);
    await state.receive(endpoint, first.packet, handle);
    await state.receive(endpoint, send(1000).packet, handle);
    for (const old of [packet, first.packet, send(3).packet])
      await expect(new ClusterStateService(config).receive(endpoint, old, handle)).rejects.toThrow('already been used');
    await expect(state.receive(endpoint, send(1001, 'http://203.0.113.4').packet, handle)).rejects.toThrow();
    expect((await state.read()).peers[0]?.url).toBe(address);
    await state.receive(endpoint, send(1002, 'http://192.168.1.50').packet, handle);
    expect((await state.read()).peers[0]?.url).toBe('http://192.168.1.50');
    await state.leave();
    await expect(state.receive(endpoint, send(1003).packet, handle)).rejects.toThrow();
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
  it.each(['10.0.0.2', '172.16.0.2', '172.31.255.1', '192.168.1.10', '100.64.0.1', '100.127.255.254', 'fd12::2'])(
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
    '::ffff:192.168.1.10',
    'fe80::1',
    '0.0.0.0',
    'example.org',
  ])('refuses non-private or ambiguous target %s', (address) => expect(privateAddress(address)).toBe(false));
  it('accepts LAN HTTP and rejects URL credentials, queries, fragments and paths', () => {
    expect(clusterOrigin('http://192.168.0.2').origin).toBe('http://192.168.0.2');
    expect(() => clusterOrigin('http://8.8.8.8')).toThrow();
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
