import { createHash, X509Certificate } from 'node:crypto';
import type { Request } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ReceiverRequestController } from './receiver-request.controller';
import { ReceiverRequestService } from './receiver-request.service';
import { clusterTlsFixture } from '../cluster/cluster-tls.fixture';

vi.unmock('node:fs');
let fixture: ReturnType<typeof clusterTlsFixture>;
let requests: ReceiverRequestService;
const imports = { create: vi.fn(async () => ({ id: 'import-fixture' })), remove: vi.fn() };
const transport = {
  resolve: vi.fn(async (origin: string, certificate: unknown) =>
    Object.freeze({
      origin,
      hostname: 'source.example.test',
      address: '192.168.20.5',
      family: 4,
      port: '443',
      ...(certificate ? { certificate } : {}),
    }),
  ),
  json: vi.fn(async (_target: unknown, _endpoint: string, body: { nonce: string; destinationFingerprint: string }, _signal: AbortSignal) => ({
    ...body,
    version: 1,
    id: '12345678-1234-4123-8123-123456789012',
    token: 'b'.repeat(64),
    sourceFingerprint: 'c'.repeat(64),
    status: 'awaiting-approval',
    totalBytes: null,
    completedBytes: 0,
    expiresAt: Date.now() + 60_000,
  })),
};
const credentials = { password: 'disposable-password' };
const origin = 'https://source.example.test';
beforeAll(() => {
  fixture = clusterTlsFixture();
});
beforeEach(() => {
  vi.clearAllMocks();
  requests = new ReceiverRequestService(...([{}, imports, {}, transport] as unknown as ConstructorParameters<typeof ReceiverRequestService>));
});
afterEach(() => requests.onModuleDestroy());
afterAll(() => fixture?.remove());
const trust = () => ({
  sourceCertificatePem: fixture.root,
  sourceCertificateSha256: createHash('sha256').update(new X509Certificate(fixture.root).raw).digest('hex'),
  confirmSourceCertificate: true,
});

it('keeps approved trust on its own immutable request target, out of peer bodies and public job lists', async () => {
  const input = trust();
  const approved = await requests.create(1, origin, credentials, true, input);
  await requests.create(1, origin, credentials, true);
  expect(transport.resolve.mock.calls[0]?.[1]).toEqual({ pem: new X509Certificate(fixture.root).toString(), sha256: input.sourceCertificateSha256 });
  expect(transport.resolve.mock.calls[1]?.[1]).toBeUndefined();
  const firstTarget = transport.json.mock.calls[0]?.[0] as { certificate: unknown };
  expect(Object.isFrozen(firstTarget)).toBe(true);
  expect(firstTarget.certificate).toBeTruthy();
  expect((transport.json.mock.calls[1]?.[0] as { certificate?: unknown }).certificate).toBeUndefined();
  const publicState = JSON.stringify({ approved, list: requests.list(1), peerBody: transport.json.mock.calls[0]?.[2] });
  expect(publicState).not.toContain('BEGIN CERTIFICATE');
  expect(publicState).not.toContain(input.sourceCertificateSha256);
  expect(requests.list(2).outgoing).toEqual([]);
});

it('refuses invalid certificate confirmation before DNS, import creation or any message to the source', async () => {
  await expect(requests.create(1, origin, credentials, true, { ...trust(), confirmSourceCertificate: false })).rejects.toThrow('SHA-256');
  expect(transport.resolve).not.toHaveBeenCalled();
  expect(imports.create).not.toHaveBeenCalled();
  expect(transport.json).not.toHaveBeenCalled();
});

it('accepts only the agreed flat trust fields through the actual controller contract', async () => {
  const controller = new ReceiverRequestController(requests);
  const operator = { user: { id: 1, operator: true }, authMethod: 'session' } as unknown as Request;
  await expect(controller.create(operator, { ...credentials, sourceOrigin: origin, confirmRequest: true, ...trust() })).resolves.toMatchObject({
    status: 'awaiting-source-approval',
  });
  expect(() => controller.create(operator, { ...credentials, sourceOrigin: origin, confirmRequest: true, sourceCertificate: trust() })).toThrow(
    'only the requested',
  );
});
