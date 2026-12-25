import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { doorKey } from './door-key';
import { installVerifiedIngress } from './verified-ingress';

async function withIngress(
  configured: string[],
  checkManaged: (address: string) => Promise<string[]>,
  run: (app: NestExpressApplication) => Promise<void>,
) {
  const module = await Test.createTestingModule({}).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  installVerifiedIngress(app, () => configured, checkManaged);
  app.use((req: Request, res: Response) =>
    res.json({
      client: req.ip,
      secure: req.secure,
      host: req.hostname,
      forwardedUri: req.headers['x-forwarded-uri'] ?? null,
    }),
  );
  await app.listen(0, '127.0.0.1');
  try {
    await run(app);
  } finally {
    await app.close();
  }
}

const headers = {
  Host: 'direct.example',
  'X-Forwarded-For': '203.0.113.14',
  'X-Forwarded-Host': 'managed.example:8443',
  'X-Forwarded-Proto': 'https',
  'X-Forwarded-Uri': '/health',
};
const noManagedProxy = async () => [];

it('ignores forwarding metadata on a direct connection and verifies an explicit managed proxy', async () => {
  const expected = { client: '127.0.0.1', secure: false, host: 'direct.example', forwardedUri: null };
  await withIngress([], noManagedProxy, async (app) => {
    await request(app.getHttpServer()).get('/').set(headers).expect(200, expected);
    await request(app.getHttpServer()).get('/').set({ Host: 'direct.example' }).expect(200, expected);
  });
  await withIngress(['127.0.0.0/8', '192.0.2.4'], noManagedProxy, async (app) => {
    await request(app.getHttpServer()).get('/').set(headers).expect(200, {
      client: '203.0.113.14',
      secure: true,
      host: 'managed.example',
      forwardedUri: '/health',
    });
    await request(app.getHttpServer())
      .get('/')
      .set({ ...headers, 'X-Forwarded-For': '203.0.113.14, 192.0.2.4' })
      .expect(200, { client: '203.0.113.14', secure: true, host: 'managed.example', forwardedUri: '/health' });
    await request(app.getHttpServer())
      .get('/')
      .set({ ...headers, 'X-Forwarded-For': '203.0.113.14, 192.0.2.5' })
      .expect(200, { client: '192.0.2.5', secure: true, host: 'managed.example', forwardedUri: '/health' });
    await request(app.getHttpServer())
      .get('/')
      .set({ ...headers, 'X-Forwarded-Proto': 'https, https' })
      .expect(200, expected);
  });
});

it('believes Host when it asks for an app, and nobody who only guesses its key', async () => {
  await withIngress([], noManagedProxy, async (app) => {
    const ask = (key: string) =>
      request(app.getHttpServer())
        .get('/')
        .set({ ...headers, 'X-Orbis-Door': key });
    await ask(doorKey).expect(200, { client: '203.0.113.14', secure: true, host: 'managed.example', forwardedUri: '/health' });
    await ask('0'.repeat(doorKey.length)).expect(200, { client: '127.0.0.1', secure: false, host: 'direct.example', forwardedUri: null });
  });
});

it('keeps a managed proof on its own TCP connection and refuses duplicate forwarded fields', async () => {
  const proxy = vi.fn(async (address: string) => [address]);
  await withIngress([], proxy, async (app) => {
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = (proto: string | string[] = 'https') =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        http
          .get({ hostname: '127.0.0.1', port, agent, headers: { ...headers, 'X-Forwarded-Proto': proto } }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
              body += chunk;
            });
            response.on('end', () => resolve(JSON.parse(body)));
            response.on('error', reject);
          })
          .on('error', reject);
      });
    try {
      expect((await get()).secure).toBe(true);
      expect((await get()).secure).toBe(true);
      expect(proxy).toHaveBeenCalledOnce();
      expect(await get(['https', 'http'])).toEqual({ client: '127.0.0.1', secure: false, host: 'direct.example', forwardedUri: null });
      expect((await get()).secure).toBe(true);
      expect(proxy).toHaveBeenCalledOnce();
    } finally {
      agent.destroy();
    }
    await request(app.getHttpServer()).get('/').set(headers).expect(200);
    expect(proxy).toHaveBeenCalledTimes(2);
  });
});

it('trusts another proxy as soon as the setting changes', async () => {
  let trusted: string[] = [];
  const module = await Test.createTestingModule({}).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  installVerifiedIngress(app, () => trusted, noManagedProxy);
  app.use((req: Request, res: Response) => res.json({ client: req.ip }));
  await app.listen(0, '127.0.0.1');
  try {
    await request(app.getHttpServer()).get('/').set(headers).expect(200, { client: '127.0.0.1' });
    trusted = ['127.0.0.1'];
    await request(app.getHttpServer()).get('/').set(headers).expect(200, { client: '203.0.113.14' });
  } finally {
    await app.close();
  }
});
