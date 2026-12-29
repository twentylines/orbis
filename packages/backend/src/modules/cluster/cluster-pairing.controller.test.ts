import { type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { ExpressAdapter } from '@nestjs/platform-express';
import { fromAny } from '@total-typescript/shoehorn';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { beforeEach, expect, it, vi } from 'vitest';
import type { LoggerService } from '@/core/logger/logger.service';
import { AuthGuard } from '../auth/auth.guard';
import { HostUpdatesGuard } from '../host-updates/host-updates.guard';
import { ClusterPairingController, ClusterPairingExceptionFilter, ClusterPairingPeerController } from './cluster-pairing.controller';
import type { TransferIngress } from '../host-transfer/transfer-ingress';
import type { ClusterPairingService } from './cluster-pairing.service';
import { ClusterIngress } from './cluster-peer.controller';
const pairing = { create: vi.fn(), decide: vi.fn(), request: vi.fn(), reveal: vi.fn(), owner: vi.fn(async (id: number) => id) };
let trustedProxyIps: string[] = [];
const config = { get: () => ({ trustedProxyIps }) } as unknown as ConfigurationService;
const managed = { addresses: vi.fn(async (_address: string): Promise<string[]> => []) };
const ingress = new ClusterIngress(config, managed as unknown as TransferIngress);
const controller = new ClusterPairingController(pairing as unknown as ClusterPairingService, ingress);
const peer = new ClusterPairingPeerController(pairing as unknown as ClusterPairingService, ingress, fromAny({ greet: vi.fn() }));
const request = (overrides: Partial<Request> = {}) =>
  ({
    method: 'POST',
    url: '/cluster/pairing/requests',
    protocol: 'https',
    secure: true,
    socket: { remoteAddress: '192.168.40.10', encrypted: true },
    ip: '192.168.40.10',
    rawHeaders: [],
    headers: { host: 'local.home.arpa', origin: 'https://local.home.arpa' },
    cookies: { 'runtipi-sid': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    authMethod: 'session',
    user: { id: 1, operator: true },
    ...overrides,
  }) as Request;
const context = (req: Request) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as ExecutionContext;
const authGuard = new AuthGuard({ debug: vi.fn() } as unknown as LoggerService);
beforeEach(() => {
  vi.clearAllMocks();
  trustedProxyIps = [];
});
it.each(['cli', 'forward-auth', undefined] as const)('refuses %s as a browser pairing actor', async (authMethod) => {
  expect(() => new HostUpdatesGuard().canActivate(context(request({ authMethod })))).toThrow('operator session');
});
it('existing session operator and Origin guards still refuse cross-site requests', async () => {
  const cross = request({ headers: { host: 'local.home.arpa', origin: 'https://other.example' } });
  await expect(authGuard.canActivate(context(cross))).rejects.toThrow('Invalid request origin');
  expect(() => new HostUpdatesGuard().canActivate(context(request({ authMethod: 'cli' })))).toThrow('operator session');
});
it.each(['request', 'reveal'] as const)('%s accepts private HTTP without browser authority', async (action) => {
  const good = request({ secure: false, headers: {}, cookies: {}, authMethod: undefined, user: undefined });
  await peer[action](good, { protocol: 'fixture' });
  expect(pairing[action]).toHaveBeenCalledWith({ protocol: 'fixture' }, good.ip);
  for (const req of [
    request(),
    request({ headers: { cookie: 'opaque' } }),
    request({ headers: { 'sec-fetch-site': 'cross-site' } }),
    request({ headers: { authorization: 'Bearer x' } }),
  ])
    await expect(peer[action](req, {})).rejects.toThrow('Only a paired server');
  await expect(peer[action](request({ headers: {}, ip: '8.8.8.8', socket: { remoteAddress: '8.8.8.8' } as Request['socket'] }), {})).rejects.toThrow(
    'private LAN',
  );
});
it('removes account bodies from the request before awaiting service work', async () => {
  const body = { password: 'private-test-password', totpCode: '123456', digits: '432123' };
  const req = request({ body, secure: false });
  await controller.approve(req, 'id', body);
  expect(req.body).toEqual({});
  expect(body).toEqual({});
  expect(pairing.decide).toHaveBeenCalledWith('id', 1, { password: 'private-test-password', totpCode: '123456', digits: '432123' }, true);
});

it('unexpected account failures are returned without request bodies or error details', () => {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn();
  const host = { switchToHttp: () => ({ getResponse: () => ({ status, json }) }) } as unknown as import('@nestjs/common').ArgumentsHost;
  new ClusterPairingExceptionFilter().catch(new Error('private-test-password'), host);
  expect(status).toHaveBeenCalledWith(503);
  expect(JSON.stringify(json.mock.calls)).not.toContain('private-test-password');
  expect(json.mock.calls[0]?.[0].message).toContain('not confirmed');
});

it('actual Express secure getter can be spoofed through globally trusted forwarded protocol', async () => {
  const app = new ExpressAdapter().getInstance();
  app.set('trust proxy', true);
  const req = Object.create(app.request) as Request;
  Object.assign(req, {
    app,
    socket: { remoteAddress: '192.168.40.99', encrypted: false },
    headers: { 'x-forwarded-proto': 'https' },
    rawHeaders: ['X-Forwarded-Proto', 'https'],
  });
  expect(req.protocol).toBe('https');
  expect(req.secure).toBe(true);
  expect((req.socket as typeof req.socket & { encrypted?: boolean }).encrypted).toBe(false);
  await expect(ingress.address(req)).rejects.toThrow('private LAN');
});

it('reports direct private TLS availability and rejects unconfigured or neighboring ingress', async () => {
  expect(await ingress.address(request(), true)).toBe('192.168.40.10');
  const throughProxy = request({
    socket: { remoteAddress: '192.168.40.2' } as Request['socket'],
    ip: '192.168.40.10',
    rawHeaders: ['X-Forwarded-For', '192.168.40.10', 'X-Forwarded-Proto', 'https'],
    headers: { 'x-forwarded-for': '192.168.40.10', 'x-forwarded-proto': 'https' },
  });
  await expect(ingress.address(throughProxy)).rejects.toThrow('private LAN');
  trustedProxyIps = ['192.168.40.2'];
  expect(await ingress.address(throughProxy)).toBe('192.168.40.10');
  await expect(peer.request(throughProxy, {})).resolves.not.toThrow();
  trustedProxyIps = [];
  managed.addresses.mockResolvedValueOnce(['192.168.40.2']);
  expect(await ingress.address(throughProxy)).toBe('192.168.40.10');
  expect(managed.addresses).toHaveBeenLastCalledWith('192.168.40.2');
  trustedProxyIps = ['192.168.40.0/24'];
  await expect(ingress.address(throughProxy)).rejects.toThrow('private LAN');
});
