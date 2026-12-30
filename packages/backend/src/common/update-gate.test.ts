import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { restorationMiddleware } from './restoration-status';
import { currentUpdate, followUpdate, updateHoldsOrbis } from './update-gate';

let directory: string;
let host: http.Server;
let job: Record<string, unknown> | null;
let app: INestApplication;
const running = (phase: string) => ({ id: 'one', state: 'running', phase, targetTag: 'v0.9.15-beta.2', from: 'v0.9.15-beta.1' });
const status = async () => (await request(app.getHttpServer()).get('/api/system/operation-status')).body;
const code = async (method: 'get' | 'post', address: string) => (await request(app.getHttpServer())[method](address)).status;

beforeAll(async () => {
  app = (await Test.createTestingModule({}).compile()).createNestApplication();
  app.use(restorationMiddleware);
  app.use((_request: unknown, response: Response) => void response.json({ reached: true }));
  await app.init();
});
afterAll(() => app.close());
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-gate-'));
  const socket = path.join(directory, 'host.sock');
  vi.stubEnv('ORBIS_HOST_SOCKET', socket);
  host = http.createServer((_request, response) => response.end(JSON.stringify({ available: true, job })));
  await new Promise<void>((resolve) => host.listen(socket, resolve));
});
afterEach(async () => {
  job = null;
  await vi.waitFor(() => expect(currentUpdate()).toBeNull(), 3000);
  host.close();
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true });
});

it('stays closed until the installer is done with this version', async () => {
  job = running('verifying');
  const over = vi.fn();
  await followUpdate(over);
  expect(await status()).toEqual({ state: 'updating', operation: 'update', stage: 'verifying' });
  for (const address of ['/api/apps/installed', '/api/marketplace', '/api/mcp']) expect(await code('get', address)).toBe(503);
  expect(await code('post', '/api/auth/login')).toBe(503);
  for (const address of ['/api/health', '/api/auth/traefik', '/api/host-updates/status', '/login']) expect(await code('get', address)).toBe(200);
  job = { ...running('complete'), state: 'complete' };
  await vi.waitFor(() => expect(over).toHaveBeenCalledOnce(), 3000);
  expect(await status()).toEqual({ state: 'idle' });
  expect(await code('get', '/api/apps/installed')).toBe(200);
});

it('keeps the dashboard and cancellation available until Memory Lane finishes', async () => {
  job = running('backing-up');
  await followUpdate(() => undefined);
  expect(await status()).toMatchObject({ state: 'updating', stage: 'preparing' });
  expect(await code('post', '/api/host-updates/cancel')).toBe(200);
  expect(await code('get', '/api/host-updates/status')).toBe(200);
});

it('shows the update everywhere while it downloads, and keeps working until then', async () => {
  job = { ...running('downloading'), targetTag: 'v0.9.15-beta.0' };
  await followUpdate(() => undefined);
  expect(await status()).toEqual({ state: 'downgrading', operation: 'downgrade', stage: 'downloading' });
  expect(updateHoldsOrbis()).toBe(false);
  expect(await code('get', '/api/apps/installed')).toBe(200);
});

it('opens when nobody finishes the update or the host service is away', async () => {
  job = { ...running('verifying'), state: 'interrupted' };
  await followUpdate(() => undefined);
  expect(await status()).toEqual({ state: 'idle' });

  const now = Date.now();
  const read = vi.fn().mockResolvedValueOnce({ operation: 'update', stage: 'verifying' }).mockRejectedValue(new Error('away'));
  await followUpdate(() => undefined, read);
  expect(updateHoldsOrbis()).toBe(true);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 25_000);
  await vi.waitFor(() => expect(currentUpdate()).toBeNull(), 3000);
  clock.mockRestore();
});

it('does not take a failed answer for the end of the update', async () => {
  const verifying = { operation: 'update' as const, stage: 'verifying' as const };
  const read = vi
    .fn()
    .mockResolvedValue(verifying)
    .mockRejectedValueOnce(new Error('busy'))
    .mockResolvedValueOnce(verifying)
    .mockRejectedValueOnce(new Error('busy'));
  await followUpdate(() => undefined, read);
  expect(updateHoldsOrbis()).toBe(true);
  await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(3), 3000);
  expect(updateHoldsOrbis()).toBe(true);
  read.mockResolvedValue(null);
  await vi.waitFor(() => expect(currentUpdate()).toBeNull(), 3000);
});

it('closes later when Host answers late', async () => {
  const read = vi.fn().mockRejectedValue(new Error('starting'));
  await followUpdate(() => undefined, read);
  expect(currentUpdate()).toBeNull();
  read.mockResolvedValue({ operation: 'update', stage: 'verifying' });
  await vi.waitFor(() => expect(updateHoldsOrbis()).toBe(true), 3000);
  read.mockResolvedValue(null);
  await vi.waitFor(() => expect(currentUpdate()).toBeNull(), 3000);
});

it('never stays closed for good', async () => {
  const read = vi.fn().mockResolvedValue({ operation: 'update', stage: 'verifying' });
  const now = Date.now();
  await followUpdate(() => undefined, read);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 9 * 60_000);
  await vi.waitFor(() => expect(currentUpdate()).toBeNull(), 3000);
  clock.mockRestore();
});
