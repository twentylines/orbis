import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { OutgoingTransfer, TransferRequests } from '@runtipi/common/types';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthGuard } from '../auth/auth.guard';
import { ReceiverRequestController, ReceiverRequestPeerController } from '../host-transfer/receiver-request.controller';
import { ReceiverRequestService } from '../host-transfer/receiver-request.service';
import { TransferIngress } from '../host-transfer/transfer-ingress';
import { TransferTransport } from '../host-transfer/transfer-transport';
import { BackupImportsService } from './backup-imports.service';
import { HostBackups, type HostBackup } from './host-backups';
import { SystemBackupsService } from './system-backups.service';

const servers: INestApplication[] = [];
const folders: string[] = [];
const contents = randomBytes(1024 * 1024 * 3 + 41);
const routes = '/api/system-backups/transfers/requests';
const password = 'operator test password';

async function backend() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-transfer-'));
  folders.push(root);
  const items = new Map<string, HostBackup>();
  const host = new HostBackups(
    {
      backups: async (action: string, input?: { id: string }) => {
        if (!action && !input) return { backups: [...items.values()] };
        if (action === '/receive' || !action) {
          const id = randomUUID();
          const making = !action;
          const item: HostBackup = {
            id,
            expires: null,
            reason: null,
            label: null,
            review: null,
            owner: 1,
            created: 1,
            changed: 1,
            notes: [],
            local: false,
            done: 0,
            total: null,
            origin: making ? 'made' : 'brought',
            state: making ? 'ready' : 'waiting',
            step: making ? 'done' : 'upload',
            size: making ? contents.length : 0,
          };
          items.set(id, item);
          await fs.mkdir(path.dirname(host.file(id)), { recursive: true });
          if (making) await fs.writeFile(host.file(id), contents);
          return item;
        }
        const item = items.get(input?.id ?? '');
        if (!item) throw new Error('Unknown backup');
        if (action === '/received') return Object.assign(item, { step: 'uploaded', size: (await fs.stat(host.file(item.id))).size });
        if (action === '/remove') items.delete(item.id);
        return item;
      },
    } as never,
    { get: () => ({ dataDir: root }) } as never,
  );
  const auth = {
    verifySensitiveAction: vi.fn(async (_id, proof) => {
      expect(proof).toBe(password);
    }),
  };
  const made = new SystemBackupsService(host, auth as never, {} as never, {} as never);
  const brought = new BackupImportsService(host, auth as never);
  const transport = new TransferTransport();
  vi.spyOn(transport, 'resolve').mockImplementation(async (origin) => ({
    origin: String(origin),
    hostname: '127.0.0.1',
    family: 4,
    address: '127.0.0.1',
    port: new URL(String(origin)).port,
  }));
  const service = new ReceiverRequestService(made, brought, auth as never, transport);
  const module = await Test.createTestingModule({
    controllers: [ReceiverRequestController, ReceiverRequestPeerController],
    providers: [
      { provide: ReceiverRequestService, useValue: service },
      { provide: TransferIngress, useValue: {} },
    ],
  })
    .overrideGuard(AuthGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app = module.createNestApplication({ logger: false });
  servers.push(app);
  app.setGlobalPrefix('api');
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.1.10', configurable: true });
    req.user = { id: 1, operator: true } as Request['user'];
    req.authMethod = 'session';
    next();
  });
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  const call = async <T = TransferRequests>(suffix = '', body?: object) => {
    const response = await fetch(
      origin + routes + suffix,
      body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {},
    );
    const result = await response.json();
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result as T;
  };
  return { call, origin, host, items, auth, transport };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((app) => app.close()));
  await Promise.all(folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })));
});

it('pairs two Nest backends over HTTP, resumes a dropped connection and saves one exact backup', async () => {
  const old = await backend();
  const fresh = await backend();
  const open = vi.spyOn(old.host, 'open');
  const download = fresh.transport.download.bind(fresh.transport);
  vi.spyOn(fresh.transport, 'download').mockImplementationOnce(async (...args) => {
    const response = await download(...args);
    let read = 0;
    const count = (data: Buffer) => {
      read += data.length;
      if (read > 400_000) response.destroy();
    };
    response.on('data', count);
    return response;
  });
  const transfer = await fresh.call<OutgoingTransfer>('', { password, sourceOrigin: old.origin, confirmRequest: true });
  const [incoming] = (await old.call()).incoming;
  if (!incoming) throw new Error('Missing request');
  expect(incoming.digits).toMatch(/^\d{6}$/);
  expect(incoming.digits).toBe(transfer.digits);
  expect(old.items.size).toBe(0);
  await old.call(`/incoming/${incoming.id}/approve`, { password, digits: transfer.digits });
  await vi.waitFor(async () => expect((await fresh.call()).outgoing[0]).toMatchObject({ status: 'complete', completedBytes: contents.length }), {
    timeout: 13_000,
    interval: 200,
  });
  expect((await old.call()).incoming[0]).toMatchObject({ status: 'complete', completedBytes: contents.length });
  expect(old.auth.verifySensitiveAction).toHaveBeenCalledOnce();
  expect(fresh.auth.verifySensitiveAction).toHaveBeenCalledOnce();
  expect(open.mock.calls[1]?.[1]).toBeGreaterThan(0);
  expect((await fs.readFile(fresh.host.file(transfer.importId))).equals(contents)).toBe(true);
  expect(fresh.items.size).toBe(1);
}, 20_000);

it('cancels from the receiver before approval and discards the reserved import', async () => {
  const old = await backend();
  const fresh = await backend();
  const transfer = await fresh.call<OutgoingTransfer>('', { password, sourceOrigin: old.origin, confirmRequest: true });
  await fresh.call(`/outgoing/${transfer.id}/cancel`, {});
  expect((await old.call()).incoming[0]?.status).toBe('cancelled');
  expect(fresh.items.size).toBe(0);
  expect(old.items.size).toBe(0);
});
