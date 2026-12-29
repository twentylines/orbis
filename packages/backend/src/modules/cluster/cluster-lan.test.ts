import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { fromAny } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { LoggerService } from '@/core/logger/logger.service';
import { ClusterStateService } from './cluster-state.service';
import { ClusterTailnetService } from './cluster-tailnet.service';
import { ClusterIngress, ClusterPeerController } from './cluster-peer.controller';
import { ClusterPairingController, ClusterPairingPeerController } from './cluster-pairing.controller';
import { ClusterPairingService } from './cluster-pairing.service';
import { ClusterService } from './cluster.service';
import { ClusterSyncService } from './cluster-sync.service';
import { ClusterPlatformAccessService } from './cluster-platform-access';

vi.unmock('node:fs');

it.each(['delivered', 'lost'])('pairs HTTP dashboards with the reply %s and learns authenticated address changes', async (reply) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pair-http-'));
  const wire: string[] = [];
  const server = async (ip: string, other: string) => {
    const settings = { internalIp: ip, port: 8080, localDomain: 'orbis.lan' };
    const config = { get: (key: string) => (key === 'directories' ? { dataDir: path.join(root, ip) } : settings) };
    const state = new ClusterStateService(fromAny(config));
    const pairing = new ClusterPairingService(
      state,
      fromAny({ verifySensitiveAction: async (_id: number, password: string) => ({ operator: password === 'local-only' }) }),
      fromAny({ getFirstOperator: async () => ({ id: 1 }) }),
    );
    const service = mock<ClusterService>();
    service.peer.mockImplementation(async (identity, body) => {
      await state.authorize(identity, body);
      if (body.resource === 'icon') return { dataUrl: 'private-icon' };
      if (body.action === 'group') return { group: 'mine' };
      throw new ConflictException('Private refusal');
    });
    const module = await Test.createTestingModule({
      controllers: [ClusterPairingController, ClusterPairingPeerController, ClusterPeerController],
      providers: [
        { provide: ClusterStateService, useValue: state },
        { provide: ClusterPairingService, useValue: pairing },
        { provide: ClusterService, useValue: service },
        { provide: ClusterIngress, useValue: { address: () => other } },
        { provide: LoggerService, useValue: mock<LoggerService>() },
        { provide: ClusterTailnetService, useValue: {} },
        { provide: ClusterSyncService, useValue: {} },
        { provide: ClusterPlatformAccessService, useValue: {} },
      ],
    }).compile();
    const app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.headers.origin) {
        req.user = { id: 1, operator: true } as Request['user'];
        req.authMethod = 'session';
      } else if (req.method === 'POST') {
        req.on('data', (data) => wire.push(data.toString()));
        const send = res.send.bind(res);
        res.send = (data) => {
          wire.push(String(data));
          return send(data);
        };
      }
      next();
    });
    await app.listen(0, '127.0.0.1');
    const api = request(app.getHttpServer());
    const base = '/api/cluster/pairing/requests';
    const origin = await app.getUrl();
    return {
      app,
      pairing,
      state,
      settings,
      port: new URL(origin).port,
      api,
      post: (suffix: string, body: object) =>
        api
          .post(base + suffix)
          .set('Origin', origin)
          .send(body),
      list: () => api.get(base).set('Origin', origin).expect(200),
    };
  };
  const ipA = '192.168.7.51';
  const ipB = '192.168.7.52';
  const a = await server(ipA, ipB);
  const b = await server(ipB, ipA);
  const original = http.request;
  vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
    if (options.hostname === ipA || options.hostname === ipB) {
      const target = options.hostname === ipA ? a : b;
      return original({ ...options, hostname: '127.0.0.1', port: target.port, lookup: undefined }, callback);
    }
    return original(options, callback);
  }) as typeof http.request);
  try {
    await a.state.create('Private group', 'Kitchen');
    await a.api.get('/api/cluster/pairing/requests').expect(401);
    const { id, digits } = (await a.post('', { url: `http://${ipB}:8080`, confirmRequest: true }).expect(201)).body;
    expect((await b.list()).body.incoming).toMatchObject([{ id, digits, name: 'Kitchen' }]);
    await b.post(`/incoming/${id}/approve`, { password: 'local-only', digits }).expect(202);
    if (reply === 'lost') {
      const control = b.pairing.control.bind(b.pairing);
      vi.spyOn(b.pairing, 'control').mockImplementation(async (...args) => {
        const result = await control(...args);
        if (args[0] === 'confirm') throw new Error('Lost reply');
        return result;
      });
    }
    await a.post(`/outgoing/${id}/approve`, { digits }).expect(202);
    if (reply === 'lost') {
      expect((await a.state.read()).confirming?.[0]?.id).toBe(id);
      await vi.waitFor(async () => expect((await a.state.read()).peers).toHaveLength(1), { timeout: 6000 });
    }
    expect((await a.list()).body.outgoing[0].status).toBe('complete');
    const member = (await b.state.read()).id;
    const admin = (await a.state.read()).id;
    const read = () => a.state.send(member, { action: 'read', resource: 'icon' });
    expect(await read()).toEqual({ dataUrl: 'private-icon' });
    await expect(a.state.send(member, { action: 'command', command: 'private-command' })).rejects.toThrow('Private refusal');
    await a.state.transaction((s) => {
      if (s.peers[0]) s.peers[0].url = 'https://old.lan';
    });
    b.settings.internalIp = '192.168.7.54';
    await b.state.send(admin, { action: 'group', op: 'info' });
    expect((await a.state.read()).peers[0]?.url).toBe('http://192.168.7.54:8080');
    expect(wire.length).toBeGreaterThan(10);
    expect(wire.join('')).not.toMatch(/private-icon|private-command|Private refusal|Private group|Kitchen|password|local-only|digits|secret/);
    await b.api.post('/api/cluster/peer').send({ action: 'read', resource: 'icon' }).expect(401);
  } finally {
    vi.restoreAllMocks();
    await Promise.all([a.app.close(), b.app.close()]);
    await fs.rm(root, { recursive: true, force: true });
  }
});
