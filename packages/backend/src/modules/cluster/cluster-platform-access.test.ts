import { fromAny } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { PlatformAccessService } from '../platform-access/platform-access.service';
import {
  ClusterPlatformAccessService,
  projectPairedPlatformAccess,
  signPeerPlatformAccess,
  verifyPeerPlatformAccess,
} from './cluster-platform-access';
import type { ClusterPeer, ClusterStateService } from './cluster-state.service';
import * as transport from './cluster-transport';

const request = { version: 1, action: 'read-platform-apps' };
const authority = { memberId: 'member', adminId: 'hub', nonce: 'b'.repeat(48), secret: 'a'.repeat(64) };
const endpoint = (name: string, net = 'fixture-tailnet') => `https://${name}.${net}.ts.net/`;
const ready = (url: string) => ({ state: 'ready', url, reason: null }) as const;
const receipt = (name: string, apps = {}) => ({ version: 1 as const, dashboardUrl: endpoint(name), apps });

it('binds the signed JSON bytes to the specific request and pair including a fresh nonce', () => {
  const payload = receipt('member');
  const proof = signPeerPlatformAccess(authority, request, payload);
  expect(verifyPeerPlatformAccess(proof, authority, request)).toEqual(payload);
  for (const variation of [
    { ...authority, nonce: 'c'.repeat(48) },
    { ...authority, memberId: 'other' },
    { ...authority, adminId: 'other' },
    { ...authority, secret: 'different' },
  ])
    expect(verifyPeerPlatformAccess(proof, variation, request)).toBeNull();
  expect(verifyPeerPlatformAccess(proof, authority, { ...request, version: 2 })).toBeNull();
  expect(verifyPeerPlatformAccess({ ...proof, payload: JSON.stringify(receipt('other')) }, authority, request)).toBeNull();
});

it('reserves local authorities and rejects duplicate peer hostnames across apps, ports and Dashboards', () => {
  const local = { dashboardUrl: endpoint('hub'), apps: { 'local:store': ready(endpoint('original')) } };
  const verified = ready(`${endpoint('unique')}ui?view=grid`);
  const projection = projectPairedPlatformAccess(
    local,
    new Map<string, unknown>([
      [
        'one',
        receipt('first', {
          'shared:store': ready(endpoint('shared')),
          'reserved:store': ready(endpoint('original')),
          'dashboard:store': ready(endpoint('second')),
          'foreign:store': ready(endpoint('app', 'different-tailnet')),
          'usable:store': verified,
        }),
      ],
      [
        'two',
        receipt('second', {
          'different-urn:store': ready(endpoint('shared').replace('.ts.net/', '.ts.net:8443/')),
          'own:store': ready(endpoint('second')),
        }),
      ],
      ['three', receipt('duplicate-dashboard')],
      ['four', receipt('duplicate-dashboard')],
      ['five', { ...receipt('foreign'), dashboardUrl: endpoint('foreign', 'different-tailnet') }],
    ]),
  );
  expect(Object.keys(projection.servers)).toEqual(['one', 'two']);
  expect(projection.servers.one?.apps['usable:store']).toEqual(verified);
  expect(Object.values(projection.servers.one?.apps ?? {}).filter(({ state }) => state === 'unavailable')).toHaveLength(4);
  expect(Object.values(projection.servers.two?.apps ?? {}).every(({ reason }) => reason === 'route-conflict')).toBe(true);
  expect(local.apps['local:store']).toEqual(ready(endpoint('original')));
});

it('signs a member response only after membership authentication and current authority readback', async () => {
  const state = mock<ClusterStateService>();
  const access = mock<PlatformAccessService>();
  const service = new ClusterPlatformAccessService(state, access);
  const member = { id: authority.memberId, role: 'member', admin: { id: authority.adminId, secret: authority.secret } };
  state.authorizeMembership.mockRejectedValueOnce(new Error('Invalid cluster signature'));
  await expect(service.peer({}, request)).rejects.toThrow('Invalid cluster signature');
  expect(access.launches).not.toHaveBeenCalled();
  state.authorizeMembership.mockResolvedValue(authority);
  access.status.mockResolvedValue(fromAny({ dashboardUrl: endpoint('member') }));
  const memberRoutes = {
    version: 1 as const,
    apps: { 'app:store': ready(endpoint('app')), 'headless:store': { state: 'unavailable', url: null, reason: 'no-web-interface' } as const },
    tcpEndpoints: {
      'headless:store': [{ protocol: 'tcp', host: 'orbis-app-aaaaaaaaaaaaaaaaaaaaaaaa.fixture-tailnet.ts.net', port: 25565 } as const],
    },
    udpEndpoints: {
      'headless:store': [{ protocol: 'udp', host: 'orbis-udp-aaaaaaaaaaaaaaaaaaaaaaaa.fixture-tailnet.ts.net', port: 25565 } as const],
    },
  };
  access.launches.mockResolvedValue(memberRoutes);
  state.read.mockResolvedValueOnce(fromAny(member));
  expect(verifyPeerPlatformAccess(await service.peer({}, request), authority, request)).toEqual({
    ...memberRoutes,
    dashboardUrl: endpoint('member'),
  });
  expect(access.launches).toHaveBeenCalledWith(new URL(endpoint('member')).origin);
  state.read.mockResolvedValueOnce(fromAny({ ...member, admin: { ...member.admin, secret: 'rotated' } }));
  await expect(service.peer({}, request)).rejects.toThrow('The server pairing changed');
});

it('projects signed peer TCP and UDP routes while rejecting host collisions and protected-app endpoints', () => {
  const tcp = (label: string, family = 'tcp') => ({
    protocol: 'tcp' as const,
    host: `orbis-${family}-${label.repeat(24)}.fixture-tailnet.ts.net`,
    port: 1883,
  });
  const udp = (label: string) => ({ ...tcp(label, 'udp'), protocol: 'udp' as const });
  const app = ready(endpoint('broker'));
  const headless = { state: 'unavailable', url: null, reason: 'no-web-interface' } as const;
  const protectedApp = { ...headless, reason: 'auth-required' };
  const local = {
    dashboardUrl: endpoint('hub'),
    apps: {},
    tcpEndpoints: { 'local:store': [tcp('a', 'app')] },
    udpEndpoints: { 'local:store': [udp('a')] },
  };
  const first = {
    ...receipt('first', { 'broker:store': app, 'local-collision:store': headless, 'duplicate:store': headless, 'protected:store': protectedApp }),
    tcpEndpoints: {
      'broker:store': [tcp('b')],
      'local-collision:store': [tcp('a', 'app')],
      'duplicate:store': [tcp('c', 'app')],
      'protected:store': [tcp('d')],
      'missing:store': [tcp('e', 'app')],
    },
    udpEndpoints: {
      'broker:store': [udp('b')],
      'local-collision:store': [udp('a')],
      'duplicate:store': [udp('c')],
      'protected:store': [udp('d')],
      'missing:store': [udp('e')],
    },
  };
  const second = {
    ...receipt('second', { 'same:store': headless, 'foreign:store': headless }),
    tcpEndpoints: {
      'same:store': [tcp('c', 'app')],
      'foreign:store': [{ ...tcp('f', 'app'), host: tcp('f', 'app').host.replace('fixture-tailnet', 'other-tailnet') }],
    },
    udpEndpoints: { 'same:store': [udp('c')], 'foreign:store': [tcp('f', 'app')] },
  };
  const projection = projectPairedPlatformAccess(
    local,
    new Map<string, unknown>([
      ['first', first],
      ['second', second],
    ]),
  );
  expect(projection.servers.first?.apps['broker:store']).toEqual(app);
  expect(projection.servers.first?.tcpEndpoints).toEqual({ 'broker:store': [tcp('b')] });
  expect(projection.servers.second?.tcpEndpoints).toBeUndefined();
  expect(projection.servers.first?.udpEndpoints).toEqual({ 'broker:store': [udp('b')] });
  expect(projection.servers.second?.udpEndpoints).toBeUndefined();
});

it('ignores legacy unsigned replies and a peer revoked while its signed reply is in flight', async () => {
  const state = mock<ClusterStateService>();
  const access = mock<PlatformAccessService>();
  const peer: ClusterPeer = { id: authority.memberId, name: 'Peer', url: 'http://192.168.12.5', secret: authority.secret, insecureLan: true };
  const admin = { id: authority.adminId, role: 'admin', peers: [peer] };
  const status = { mode: 'tailscale', dashboardUrl: endpoint('hub') };
  access.status.mockResolvedValue(fromAny(status));
  access.launches.mockResolvedValue({ version: 1, apps: {} });
  const send = vi.spyOn(transport, 'clusterRequest').mockImplementation(async (_url, _endpoint, body, headers) => {
    const nonce = (headers as Record<string, string>)['x-orbis-nonce'] ?? '';
    return signPeerPlatformAccess({ ...authority, nonce }, body, receipt('member', { 'app:store': ready(endpoint('app')) })) as never;
  });
  try {
    const service = new ClusterPlatformAccessService(state, access);
    state.read.mockResolvedValue(fromAny(admin));
    expect(await service.paired(endpoint('hub'))).toMatchObject({ servers: { member: { apps: { 'app:store': ready(endpoint('app')) } } } });
    expect(send).toHaveBeenCalledWith(peer.url, '/api/cluster/platform-access/peer', request, expect.any(Object), true, undefined);
    state.read.mockResolvedValueOnce(fromAny(admin)).mockResolvedValueOnce(fromAny({ ...admin, peers: [] }));
    expect(await service.paired(endpoint('hub'))).toEqual({ version: 1, servers: {} });
    send.mockResolvedValueOnce(receipt('member', { 'app:store': ready(endpoint('app')) }));
    expect(await service.paired(endpoint('hub'))).toEqual({ version: 1, servers: {} });
    access.status.mockResolvedValueOnce(fromAny({ ...status, mode: 'lan' }));
    send.mockClear();
    expect(await service.paired('http://192.168.12.4')).toEqual({ version: 1, servers: {} });
    expect(send).not.toHaveBeenCalled();
  } finally {
    send.mockRestore();
  }
});
