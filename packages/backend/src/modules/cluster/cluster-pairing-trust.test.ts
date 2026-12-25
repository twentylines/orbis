import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, X509Certificate } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { ClusterStateService } from './cluster-state.service';
import { ClusterService } from './cluster.service';
import { bindClusterCertificate, clusterCertificate } from './cluster-certificate';
import { clusterRequest } from './cluster-transport';
import { clusterTlsFixture } from './cluster-tls.fixture';

vi.unmock('node:fs');
vi.mock('./cluster-transport', async (original) => ({ ...(await original<typeof import('./cluster-transport')>()), clusterRequest: vi.fn() }));
const memberId = '01234567-89ab-4cde-8fab-0123456789ab';
const url = 'https://source.example.test:8443';
let fixture: ReturnType<typeof clusterTlsFixture>;
let root: string;
let state: ClusterStateService;
let service: ClusterService;
let config: ConfigurationService;
beforeAll(() => {
  fixture = clusterTlsFixture();
});
afterAll(() => fixture?.remove());
beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-cluster-trust-'));
  config = { get: (key: string) => (key === 'directories' ? { dataDir: root } : { localDomain: 'fixture.lan' }) } as unknown as ConfigurationService;
  state = new ClusterStateService(config);
  service = new ClusterService(...([state] as unknown as ConstructorParameters<typeof ClusterService>));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});
const pin = () => createHash('sha256').update(new X509Certificate(fixture.root).raw).digest('hex');
const pair = (secret = 'a'.repeat(64)) =>
  state.transaction((value) => {
    const certificate = clusterCertificate({ peerCertificatePem: fixture.root, peerCertificateSha256: pin(), confirmPeerCertificate: true });
    if (!certificate) throw new Error('Expected a certificate');
    value.peers = [
      { id: memberId, name: 'Joining', url, secret, insecureLan: false, tls: bindClusterCertificate(certificate, value.id, memberId, url, secret) },
    ];
  });

it('issues only actor-bound account codes', async () => {
  for (const body of [{ password: 'fixture' }, { ownerId: 2 }, { authVersion: 1 }, { allowLegacy: true }])
    await expect(service.invite(body, 1)).rejects.toThrow('only the requested');
  for (const actor of [undefined, 0, -1, 1.5, Number.NaN]) await expect(service.invite({}, actor as number)).rejects.toThrow('operator account');
  const invitation = await service.invite({}, 1);
  expect(invitation.code).toMatch(/^[A-F0-9]{24}$/);
  expect((await state.read()).invite).toMatchObject({ ownerId: 1, authVersion: 2 });
  expect((await state.read()).role).toBe('standalone');
});

it('keeps the exact member certificate and secret private, and uses the certificate for that member', async () => {
  await state.create('Fixture cluster', 'Primary');
  await pair();
  const saved = (await state.read()).peers[0];
  expect(saved?.tls).toMatchObject({ origin: url, memberId, sha256: pin() });
  const reloaded = new ClusterStateService(config);
  expect((await reloaded.read()).peers[0]?.tls).toEqual(saved?.tls);
  const publicValue = JSON.stringify(await reloaded.describe());
  expect(publicValue).toContain(pin());
  expect(publicValue).not.toContain('BEGIN CERTIFICATE');
  expect(publicValue).not.toContain('a'.repeat(64));
  expect((await fs.stat(path.join(root, 'state', 'cluster.json'))).mode & 0o777).toBe(0o600);
  await service.read(memberId, 'containers');
  expect(vi.mocked(clusterRequest).mock.calls[0]?.[5]).toEqual({ pem: new X509Certificate(fixture.root).toString(), sha256: pin() });
});

it('rejects trust copied across member/origin/identity/secret generation, and requires removal/re-pair for changed CA', async () => {
  await state.create('Fixture cluster');
  const adminId = (await state.read()).id;
  await pair();
  const original = structuredClone((await state.read()).peers[0]);
  if (!original?.tls) throw new Error('Missing paired trust');
  for (const change of [{ id: 'different-member' }, { url: 'https://changed.example.test' }, { secret: 'c'.repeat(64) }]) {
    await state.transaction((value) => {
      value.peers = [{ ...original, ...change }];
    });
    vi.mocked(clusterRequest).mockClear();
    await expect(service.read(change.id ?? original.id, 'containers')).rejects.toThrow('pair again');
    expect(clusterRequest).not.toHaveBeenCalled();
  }
  await state.transaction((value) => {
    value.peers = [original];
    value.id = 'changed-admin-generation';
  });
  vi.mocked(clusterRequest).mockClear();
  await expect(service.read(original.id, 'containers')).rejects.toThrow('pair again');
  expect(clusterRequest).not.toHaveBeenCalled();
  const tls = original.tls;
  await state.transaction((value) => {
    value.id = adminId;
    value.peers = [{ ...original, tls: { ...tls, pem: fixture.self } }];
  });
  await expect(service.read(original.id, 'containers')).rejects.toThrow();
  expect(clusterRequest).not.toHaveBeenCalled();
});

it('rejects expired persisted trust before network access, and rejects unknown persisted trust fields on reload', async () => {
  await state.create('Fixture cluster');
  await pair();
  vi.mocked(clusterRequest).mockClear();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(new X509Certificate(fixture.root).validTo));
  try {
    await expect(service.read(memberId, 'containers')).rejects.toThrow('current public');
  } finally {
    clock.mockRestore();
  }
  expect(clusterRequest).not.toHaveBeenCalled();
  await state.transaction((value) => {
    const peer = value.peers[0];
    if (!peer?.tls) throw new Error('Missing stored trust');
    Object.assign(peer.tls, { privateKey: 'must-never-load' });
  });
  await expect(new ClusterStateService(config).read()).rejects.toThrow('Invalid cluster state');
});

it('removal deletes member trust; re-pair creates a new generation and old states without TLS remain readable', async () => {
  await state.create('Fixture cluster');
  await pair();
  const first = (await state.read()).peers[0];
  await service.remove(memberId, true);
  expect((await new ClusterStateService(config).read()).peers).toEqual([]);
  await pair('d'.repeat(64));
  const second = (await state.read()).peers[0];
  expect(second?.tls?.generation).not.toBe(first?.tls?.generation);
  await state.transaction((value) => {
    value.peers = [{ id: memberId, name: 'Legacy private HTTP', url: 'http://192.168.20.5', secret: 'b'.repeat(64), insecureLan: true }];
  });
  const legacy = new ClusterStateService(config);
  expect((await legacy.read()).peers[0]?.tls).toBeUndefined();
  vi.mocked(clusterRequest).mockClear();
  await service.read(memberId, 'containers');
  expect(vi.mocked(clusterRequest).mock.calls[0]?.[4]).toBe(true);
  expect(vi.mocked(clusterRequest).mock.calls[0]?.[5]).toBeUndefined();
});
