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
import type { ClusterSharedAppsService } from './cluster-shared-apps.service';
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

it('keeps every server and its apps under its own name', () => {
  const headless = { state: 'unavailable', url: null, reason: 'no-web-interface' } as const;
  const port = (host: string, protocol = 'tcp') => ({ protocol, host: `${host}.fixture-tailnet.ts.net`, port: 25565 });
  const usable = ready(`${endpoint('photos.first')}ui?view=grid`);
  const projection = projectPairedPlatformAccess(
    endpoint('hub'),
    new Map<string, unknown>([
      [
        'one',
        {
          ...receipt('first', {
            'usable:store': usable,
            'neighbour:store': ready(endpoint('photos.second')),
            'local:store': ready(endpoint('photos.hub')),
            'dashboard:store': ready(endpoint('first')),
            'foreign:store': ready(endpoint('photos.first', 'different-tailnet')),
            'game:store': headless,
            'stopped:store': { ...headless, reason: 'app-stopped' },
          }),
          tcpEndpoints: {
            'game:store': [port('first')],
            'stopped:store': [port('first')],
            'usable:store': [port('second')],
            'missing:store': [port('first')],
          },
          udpEndpoints: { 'game:store': [port('first', 'udp')], 'usable:store': [port('first')] },
        },
      ],
      ['two', receipt('hub')],
      ['three', receipt('third')],
      ['four', receipt('third')],
      ['five', { ...receipt('foreign'), dashboardUrl: endpoint('foreign', 'different-tailnet') }],
    ]),
  );
  expect(Object.keys(projection.servers)).toEqual(['one', 'three']);
  const first = projection.servers.one;
  expect(first?.apps['usable:store']).toEqual(usable);
  expect(['neighbour', 'local', 'dashboard', 'foreign'].map((name) => first?.apps[`${name}:store`]?.reason)).toEqual(Array(4).fill('route-conflict'));
  expect(first?.tcpEndpoints).toEqual({ 'game:store': [port('first')] });
  expect(first?.udpEndpoints).toEqual({ 'game:store': [port('first', 'udp')] });
});

it('signs a member response only after membership authentication and current authority readback', async () => {
  const state = mock<ClusterStateService>();
  const access = mock<PlatformAccessService>();
  const service = new ClusterPlatformAccessService(state, access, mock<ClusterSharedAppsService>());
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
      'headless:store': [{ protocol: 'tcp', host: 'member.fixture-tailnet.ts.net', port: 25565 } as const],
    },
    udpEndpoints: {
      'headless:store': [{ protocol: 'udp', host: 'member.fixture-tailnet.ts.net', port: 25565 } as const],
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
    return signPeerPlatformAccess({ ...authority, nonce }, body, receipt('member', { 'app:store': ready(endpoint('app.member')) })) as never;
  });
  try {
    const service = new ClusterPlatformAccessService(state, access, mock<ClusterSharedAppsService>());
    state.read.mockResolvedValue(fromAny(admin));
    expect(await service.paired(endpoint('hub'))).toMatchObject({ servers: { member: { apps: { 'app:store': ready(endpoint('app.member')) } } } });
    expect(send).toHaveBeenCalledWith(peer.url, '/api/cluster/platform-access/peer', request, expect.any(Object), true, undefined);
    state.read.mockResolvedValueOnce(fromAny(admin)).mockResolvedValueOnce(fromAny({ ...admin, peers: [] }));
    expect(await service.paired(endpoint('hub'))).toEqual({ version: 1, servers: {} });
    send.mockResolvedValueOnce(receipt('member', { 'app:store': ready(endpoint('app.member')) }));
    expect(await service.paired(endpoint('hub'))).toEqual({ version: 1, servers: {} });
    access.status.mockResolvedValueOnce(fromAny({ ...status, mode: 'lan' }));
    send.mockClear();
    expect(await service.paired('http://192.168.12.4')).toEqual({ version: 1, servers: {} });
    expect(send).not.toHaveBeenCalled();
  } finally {
    send.mockRestore();
  }
});
