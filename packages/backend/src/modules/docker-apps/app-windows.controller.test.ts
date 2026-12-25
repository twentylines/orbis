import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type Dockerode from 'dockerode';
import { fromPartial } from '@total-typescript/shoehorn';
import { beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { CacheService } from '@/core/cache/cache.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { createMockApp } from '@/tests/helpers/app-mocks';
import type { AppEmbeddingService } from '../apps/app-embedding.service';
import type { AppsRepository } from '../apps/apps.repository';
import { issueBrowserSession } from '../auth/browser-session';
import type { UserRepository } from '../user/user.repository';
import type { DockerAppsService } from './docker-apps.service';
import { AppWindowsController } from './app-windows.controller';

const host = vi.hoisted(() => vi.fn());
vi.mock('../system/host-socket', () => ({ readHostSocket: host }));
const session = randomUUID();
const urn = 'notes:store';
const ip = '10.1.2.3';
const parent = `http://${ip}`;
const target = `${parent}:8096/login?lang=en`;
const container = 'f'.repeat(64);
const user = { id: 1, operator: true };
const request = fromPartial<Request>({ user, authMethod: 'session', dashboardSessionId: session, headers: { host: ip }, protocol: 'http' });
const config = mock<ConfigurationService>();
const embedding = mock<AppEmbeddingService>();
const apps = mock<AppsRepository>();
const independent = mock<DockerAppsService>();
const users = mock<UserRepository>();
const cache = mock<CacheService>();
const docker = mock<Dockerode>();
const records = new Map<string, string>();
const controller = new AppWindowsController(embedding, apps, independent, docker, config, cache, users);
const issue = () => controller.open(request, urn, target);
const running = createMockApp({ port: 8096 });
beforeEach(() => {
  vi.clearAllMocks();
  config.getConfig.mockReturnValue(
    fromPartial({ internalIp: ip, userSettings: { port: 80, sslPort: 443, listenIp: '0.0.0.0', localDomain: 'home.lan' } }),
  );
  users.getUserDtoById.mockResolvedValue(fromPartial(user));
  records.set(`session:${session}`, '1');
  records.set(`browser-session:${session}`, issueBrowserSession(session, parent).record);
  cache.get.mockImplementation((key) => records.get(key));
  apps.getAppByUrn.mockResolvedValue(running);
  embedding.check.mockResolvedValue(fromPartial({ status: 'blocked', reason: 'x-frame-options-deny' }));
  docker.listContainers.mockResolvedValue(
    fromPartial([{ Id: container, Labels: { 'runtipi.appurn': urn }, State: 'running', Ports: [{ Type: 'tcp', IP: '0.0.0.0', PublicPort: 8096 }] }]),
  );
  host.mockResolvedValue({ ticket: 'a'.repeat(64), port: 21001 });
});

it('binds the grant to the container, canonical path and session, and revokes it on sign-out', async () => {
  expect(await issue()).toEqual({ ticket: 'a'.repeat(64), port: 21001 });
  const body = host.mock.calls[0]?.[4];
  expect(body).toMatchObject({ container, ip, port: 8096, https: false, hostname: ip, path: '/login?lang=en', source: `${parent}:8096` });
  expect(JSON.stringify(body)).not.toContain(session);
  await controller.access(body.key);
  records.delete(`session:${session}`);
  await expect(controller.access(body.key)).rejects.toThrow();
  records.set(`session:${session}`, '1');
  await expect(controller.access(body.key)).rejects.toThrow();
});

it.each(['removed', 'reinstalled', 'stopped', 'protected', 'hidden', 'user-deleted'])('ends open windows when %s', async (change) => {
  await issue();
  const key = host.mock.calls[0]?.[4].key;
  if (change === 'removed') apps.getAppByUrn.mockResolvedValue(undefined);
  if (change === 'reinstalled') apps.getAppByUrn.mockResolvedValue({ ...running, id: running.id + 1 });
  if (change === 'stopped') apps.getAppByUrn.mockResolvedValue({ ...running, status: 'stopped' });
  if (change === 'protected') apps.getAppByUrn.mockResolvedValue({ ...running, enableAuth: true });
  if (change === 'hidden') apps.getAppByUrn.mockResolvedValue({ ...running, openPort: false });
  if (change === 'user-deleted') users.getUserDtoById.mockResolvedValue(undefined);
  await expect(controller.access(key)).rejects.toThrow();
});

it('does not open listeners for external links, direct apps, hidden ports, gated apps, loopback or non-browser users', async () => {
  await expect(controller.open(request, urn, 'http://outside.example:8096')).rejects.toThrow();
  await expect(controller.open({ ...request, dashboardSessionId: undefined } as Request, urn, target)).rejects.toThrow();
  embedding.check.mockResolvedValueOnce(fromPartial({ status: 'not-blocked-by-headers' }));
  await expect(issue()).rejects.toThrow();
  for (const one of [{ openPort: false }, { enableAuth: true }]) {
    apps.getAppByUrn.mockResolvedValueOnce({ ...running, ...one });
    await expect(issue()).rejects.toThrow();
  }
  docker.listContainers.mockResolvedValueOnce(
    fromPartial([
      { Id: container, Labels: { 'runtipi.appurn': urn }, State: 'running', Ports: [{ Type: 'tcp', IP: '127.0.0.1', PublicPort: 8096 }] },
    ]),
  );
  await expect(issue()).rejects.toThrow();
  expect(host).not.toHaveBeenCalled();
});

it('resolves a Docker app again at issue time and keeps the dashboard scheme', async () => {
  const id = 'd'.repeat(64);
  independent.checkWindow.mockResolvedValue({ status: 'blocked', reason: 'mixed-content', targetUrl: target });
  independent.webContainer.mockResolvedValue(container);
  const secure = fromPartial<Request>({ user, authMethod: 'session', dashboardSessionId: session, headers: { host: 'home.lan' }, protocol: 'https' });
  await controller.open(secure, `docker:${id}:8096`, target);
  expect(host.mock.calls[0]?.[4]).toMatchObject({ container, ip, https: true, secure: false, hostname: 'home.lan', dashboard: 443 });
  independent.webContainer.mockResolvedValue(undefined);
  await expect(controller.open(secure, `docker:${id}:8096`, target)).rejects.toThrow();
  expect(host).toHaveBeenCalledTimes(1);
});

it('never downgrades a TLS app to an HTTP window', async () => {
  await expect(controller.open(request, urn, `https://${ip}:8096/`)).rejects.toThrow();
  expect(host).not.toHaveBeenCalled();
});

it('keeps the server IP out of reach of regular accounts and ends windows after demotion', async () => {
  const regular = { ...user, operator: false };
  await expect(controller.open({ ...request, user: regular } as Request, urn, target)).rejects.toThrow();
  expect(host).not.toHaveBeenCalled();
  await issue();
  const key = host.mock.calls[0]?.[4].key;
  users.getUserDtoById.mockResolvedValue(fromPartial(regular));
  await expect(controller.access(key)).rejects.toThrow();
  users.getUserDtoById.mockResolvedValue(fromPartial(user));
  await expect(controller.access(key)).rejects.toThrow();
});
