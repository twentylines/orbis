import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkSetupCode, setupCodeNeeded } from './setup-code';

let folder: string;
let server: http.Server | undefined;
const asked: string[] = [];

beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-code-'));
  vi.stubEnv('ORBIS_HOST_SOCKET', path.join(folder, 'host.sock'));
});
afterEach(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
  asked.length = 0;
  vi.unstubAllEnvs();
  await fs.rm(folder, { recursive: true, force: true });
});

const host = (status: number, answer: unknown) =>
  new Promise<void>((resolve) => {
    server = http.createServer(async (request, response) => {
      let body = '';
      for await (const part of request) body += part;
      asked.push(`${request.method} ${request.url} ${body}`);
      response.writeHead(status).end(JSON.stringify(answer));
    });
    server.listen(path.join(folder, 'host.sock'), resolve);
  });

it('lets everybody in where the server shows no code', async () => {
  expect(await setupCodeNeeded()).toBe(false);
  await checkSetupCode();
  vi.stubEnv('ORBIS_HOST_SOCKET', undefined);
  await checkSetupCode();
});

it('lets everybody in while an older Host is still running', async () => {
  await host(404, {});
  expect(await setupCodeNeeded()).toBe(false);
  await checkSetupCode();
});

it('sends the code to the Host and says what is wrong with it', async () => {
  await host(200, { needed: true, accepted: true });
  expect(await setupCodeNeeded()).toBe(true);
  await checkSetupCode('4827');
  expect(asked).toEqual(['GET /v1/setup-code ', 'POST /v1/setup-code {"code":"4827"}']);
});

it.each([
  [{ accepted: false, wait: 0 }, 200, 403, 'AUTH_ERROR_SETUP_CODE_WRONG', {}],
  [{ accepted: false, wait: 61 }, 200, 429, 'AUTH_ERROR_SETUP_CODE_WAIT', { minutes: '2' }],
  [{}, 200, 403, 'AUTH_ERROR_SETUP_CODE_WRONG', {}],
  [{}, 500, 503, 'AUTH_ERROR_SETUP_CODE_UNCHECKED', {}],
])('refuses %j from a Host that says %i', async (answer, status, refused, message, intlParams) => {
  await host(status, answer);
  await expect(checkSetupCode('1111')).rejects.toMatchObject({ status: refused, response: { message, intlParams } });
});
