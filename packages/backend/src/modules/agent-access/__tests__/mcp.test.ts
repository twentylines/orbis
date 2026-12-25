import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { readJson } from '@/common/large-text';
import { AuthGuard } from '@/modules/auth/auth.guard';
import { AuthMiddleware } from '@/modules/auth/auth.middleware';
import { AuthService } from '@/modules/auth/auth.service';
import { DockerService } from '@/modules/docker/docker.service';
import { I18nService } from '@/modules/i18n/i18n.service';
import { UserRepository } from '@/modules/user/user.repository';
import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AgentAccessController } from '../agent-access.controller';
import { AgentKeysService } from '../agent-keys.service';
import { agentTools } from '../agent-tools';
import { agentTickets } from '../agent-tickets';
import { McpController } from '../mcp.controller';
import { McpService } from '../mcp.service';

const received = vi.fn();
const css = 'a { }\n'.repeat(15_000);
const agent = { name: 'Claude', rights: [] };
const info = {
  urn: 'demo:store',
  name: 'Demo',
  form_fields: [
    { env_variable: 'USERNAME', type: 'text' },
    { env_variable: 'LOGIN', type: 'password' },
  ],
};

@Controller()
@UseGuards(AuthGuard)
class DashboardRoutes {
  @Get('apps/:urn')
  app() {
    return {
      app: { status: 'running', version: 1, port: 8080, openPort: false, domain: null, config: { USERNAME: 'me', LOGIN: 'hunter2', domain: null } },
      info,
      metadata: { latestVersion: 2 },
    };
  }

  @Patch('app-lifecycle/:urn/update-config')
  change(@Req() request: Request, @Param('urn') urn: string, @Body() body: unknown) {
    received(request.authMethod, request.user?.id, urn, body);
    return { requestId: 'task-1' };
  }

  @Post('themes/publishing/:id/request')
  publish(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    received(request.agent, id, body);
    return { waiting: true };
  }

  @Get('themes/packages/:id/files')
  theme() {
    return { version: '1.0.0', digest: 'a', files: { 'theme.json': '{}', 'theme.css': css }, others: [] };
  }

  @Post('themes/check')
  check() {
    return { ok: true, messages: [], text: 'fine' };
  }

  @Delete('app-lifecycle/:urn/uninstall')
  uninstall(@Body() body: unknown) {
    received(body);
    return { requestId: 'task-2' };
  }
}

const user = { id: 3, username: 'me', password: 'hash-1', operator: true };
let folder: string;
let app: NestExpressApplication;
let base: string;
let keys: AgentKeysService;
const users = mock<UserRepository>();
const auth = mock<AuthService>();
const docker = mock<DockerService>();
const config = mock<ConfigurationService>();

beforeEach(async () => {
  received.mockReset();
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-mcp-'));
  await fs.mkdir(path.join(folder, 'state'));
  config.get.mockImplementation((key) => fromAny(key === 'directories' ? { dataDir: folder } : undefined));
  users.getUserById.mockImplementation(async (id) => (id === user.id ? fromPartial(user) : undefined));
  users.getUserDtoById.mockImplementation(async (id) => (id === user.id ? fromPartial(user) : undefined));
  auth.verifySensitiveAction.mockImplementation(async (_id, password) => {
    if (password !== 'right') throw new Error('wrong password');
    return fromPartial(user);
  });
  docker.getLogsSnapshot.mockResolvedValue({ text: 'ready\npassword=hunter2', truncated: false });
  const module = await Test.createTestingModule({
    controllers: [McpController, AgentAccessController, DashboardRoutes],
    providers: [
      AgentKeysService,
      McpService,
      I18nService,
      { provide: UserRepository, useValue: users },
      { provide: AuthService, useValue: auth },
      { provide: DockerService, useValue: docker },
      { provide: ConfigurationService, useValue: config },
      { provide: LoggerService, useValue: mock<LoggerService>() },
    ],
  }).compile();
  app = module.createNestApplication<NestExpressApplication>();
  app.setGlobalPrefix('/api');
  app.use(cookieParser());
  readJson(app);
  const middleware = new AuthMiddleware(mock<CacheService>(), config, users);
  app.use(async (request: Request, response: Response, next: NextFunction) => {
    if (request.headers['x-test-session']) {
      Object.assign(request, { user, authMethod: 'session', dashboardSessionId: 'browser' });
      return next();
    }
    await middleware.use(request, response, next);
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api`;
  keys = app.get(AgentKeysService);
});

afterEach(async () => {
  user.password = 'hash-1';
  user.operator = true;
  await app.close();
  await fs.rm(folder, { recursive: true });
  vi.useRealTimers();
});

const send = (key: string | undefined, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
const request = (method: string, params?: unknown, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const call = async (key: string, name: string, input?: unknown) => {
  const answer = (await (await send(key, request('tools/call', { name, arguments: input }))).json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  return { error: answer.result.isError === true, text: answer.result.content[0]?.text ?? '' };
};
const connect = async (access: 'view' | 'manage' | 'full' = 'manage') => (await keys.create(user, 'Claude', access, 30)).key;

it('introduces itself as Orbis and speaks the version the app asked for', async () => {
  const key = await connect();
  const hello = await (await send(key, request('initialize', { protocolVersion: '2025-03-26' }))).json();
  expect(hello).toMatchObject({ result: { protocolVersion: '2025-03-26', serverInfo: { name: 'orbis', title: 'Orbis' } } });
  expect(JSON.stringify(hello)).not.toMatch(/runtipi/i);
  expect(await (await send(key, request('initialize', { protocolVersion: '1999-01-01' }))).json()).toMatchObject({
    result: { protocolVersion: '2025-11-25' },
  });
  expect((await send(key, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  expect((await send(key, request('ping'), { 'mcp-protocol-version': '1999-01-01' })).status).toBe(400);
  expect((await fetch(`${base}/mcp`)).status).toBe(405);
  expect(await (await send(key, [request('ping', {}, 7), request('nothing', {}, 8)])).json()).toMatchObject([
    { id: 7, result: {} },
    { id: 8, error: { code: -32601 } },
  ]);
});

it('offers only the tools of the granted access and refuses the others', async () => {
  const names = async (key: string) =>
    ((await (await send(key, request('tools/list'))).json()) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
  const [view, manage, full] = [await connect('view'), await connect('manage'), await connect('full')];
  expect(await names(view)).not.toContain('control_app');
  expect(await names(manage)).toContain('control_app');
  expect(await names(manage)).not.toContain('uninstall_app');
  expect(await names(full)).toContain('uninstall_app');
  expect(await call(manage, 'uninstall_app', { app: 'demo:store' })).toMatchObject({ error: true, text: expect.stringContaining('may not use') });
  expect(received).not.toHaveBeenCalled();
  expect((await call(full, 'uninstall_app', { app: 'demo:store' })).text).toContain('task-2');
  expect(received).toHaveBeenCalledWith({ removeBackups: false });
});

it('gives existing keys nothing of what only Ask Orbis may do', async () => {
  const { key } = await keys.create(user, 'Claude', 'full', 30);
  const list = (await (await send(key, request('tools/list'))).json()) as { result: { tools: { name: string }[] } };
  const inside = Object.entries(agentTools).flatMap(([name, tool]) => (tool.inside ? [name] : []));
  expect(inside).toEqual(expect.arrayContaining(['change_settings', 'get_settings', 'test_drive', 'create_custom_app', 'control_all_apps']));
  expect(list.result.tools.filter(({ name }) => inside.includes(name))).toEqual([]);
  for (const name of inside)
    expect(await (await send(key, request('tools/call', { name, arguments: {} }))).json()).toMatchObject({
      error: { message: expect.stringContaining('no tool named') },
    });
});

it('asks to publish a theme only after a person allowed it with the password, and reads long theme files in pieces', async () => {
  const headers = { 'content-type': 'application/json', origin: base.slice(0, -4), 'x-test-session': '1' };
  const key = await connect('manage');
  const offered = async () => JSON.stringify(await (await send(key, request('tools/list'))).json()).includes('publish_theme');
  const [connected] = await keys.list(3);
  const allow = (body: object, more = headers) =>
    fetch(`${base}/agent-access/${connected?.id}/rights`, { method: 'PUT', headers: more, body: JSON.stringify(body) });

  expect(connected?.rights).toEqual([]);
  expect(await offered()).toBe(false);
  expect(await call(key, 'publish_theme', { id: 'hills' })).toMatchObject({ error: true, text: expect.stringContaining('A person has to allow it') });
  expect((await allow({ publishThemes: true })).status).toBe(400);
  expect((await allow({ publishThemes: true, password: 'wrong' })).ok).toBe(false);
  const own = agentTickets.issue(3, 'PUT', `/api/agent-access/${connected?.id}/rights`, agent);
  const { 'x-test-session': _session, ...bare } = headers;
  expect((await allow({ publishThemes: true, password: 'right' }, { ...bare, authorization: own } as never)).status).toBe(403);
  expect(await offered()).toBe(false);

  expect((await allow({ publishThemes: true, password: 'right' })).status).toBe(200);
  expect(await offered()).toBe(true);
  expect((await call(key, 'publish_theme', { id: 'hills', notes: 'New' })).text).toContain('Nothing is public yet.');
  expect(received).toHaveBeenCalledExactlyOnceWith({ name: 'Claude', rights: ['publish-themes'] }, 'hills', { notes: 'New' });
  expect((await allow({ publishThemes: false })).status).toBe(200);
  expect(await offered()).toBe(false);

  const whole = JSON.parse((await call(key, 'get_theme', { id: 'hills' })).text);
  expect(whole).toMatchObject({ files: { 'theme.json': '{}' }, more: [{ name: 'theme.css', characters: 90_000 }] });
  let text = '';
  for (let from: number | null = 0; from !== null; ) {
    const part = JSON.parse((await call(key, 'get_theme', { id: 'hills', file: 'theme.css', from })).text);
    text += part.text;
    from = part.next;
  }
  expect(text).toBe(css);
  expect((await call(key, 'get_theme', { id: 'hills', file: 'other.css' })).text).toContain('It has theme.json, theme.css.');
  expect((await call(key, 'check_theme', { files: { 'theme.css': css, 'theme.json': '{}' } })).text).toBe('{"ok":true,"messages":[]}');
  expect((await call(key, 'save_theme_draft', { files: { 'theme.css': 7 } })).text).toBe('"files.theme.css" must be text.');
});

it('takes large texts only where a theme is sent', async () => {
  const text = 'a'.repeat(150_000);
  const post = (route: string, body: string) =>
    fetch(`${base}/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base.slice(0, -4), 'x-test-session': '1' },
      body,
    });
  expect((await post('themes/check', JSON.stringify({ text }))).status).toBe(201);
  expect((await post('themes/publishing/hills/request', JSON.stringify({ text }))).status).toBe(413);
  expect((await post('themes/check', JSON.stringify({ text: text.repeat(20) }))).status).toBe(413);
  expect((await post('themes/publishing/hills/request', '{"notes":"x"}')).status).toBe(201);
});

it('hides secrets from the AI app', async () => {
  const key = await connect('view');
  const details = await call(key, 'get_app', { app: 'demo:store' });
  expect(JSON.parse(details.text)).toMatchObject({ settings: { USERNAME: 'me', LOGIN: '[hidden]' }, updateAvailable: true });
  expect(details.text).not.toContain('hunter2');
  expect((await call(key, 'get_app_logs')).text).not.toContain('hunter2');
});

it('changes only the named settings through the dashboard route', async () => {
  const key = await connect();
  expect((await call(key, 'change_app_settings', { app: 'demo:store', settings: { USERNAME: 'you' } })).error).toBe(false);
  expect(received).toHaveBeenCalledWith('session', 3, 'demo:store', { port: 8080, openPort: false, USERNAME: 'you', LOGIN: 'hunter2' });
  for (const settings of [{ LOGIN: '[hidden]' }, { NOPE: 1 }, {}])
    expect((await call(key, 'change_app_settings', { app: 'demo:store', settings })).error).toBe(true);
  expect(received).toHaveBeenCalledOnce();
});

it('refuses missing, wrong, removed and expired keys, and all keys after a new password', async () => {
  const [first, second] = [await connect(), await connect()];
  expect((await send(undefined, request('ping'))).status).toBe(401);
  expect((await send(`orbis_${'a'.repeat(43)}`, request('ping'))).status).toBe(401);
  const listed = await keys.list(3);
  await keys.remove(3, listed[0]?.id ?? '');
  expect((await send(first, request('ping'))).status).toBe(401);
  expect((await send(second, request('ping'))).status).toBe(200);
  user.password = 'hash-2';
  expect((await send(second, request('ping'))).status).toBe(401);
  expect(await keys.list(3)).toMatchObject([{ active: false }]);
  user.password = 'hash-1';
  user.operator = false;
  expect((await send(second, request('ping'))).status).toBe(401);
  user.operator = true;
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 86_400_000 });
  expect((await send(second, request('ping'))).status).toBe(401);
});

it('serves many requests at once while the last use is being noted', async () => {
  const key = await connect();
  const answers = await Promise.all(Array.from({ length: 60 }, () => send(key, request('ping'))));
  expect(answers.map((answer) => answer.status)).toEqual(Array(60).fill(200));
  expect(await keys.list(3)).toMatchObject([{ lastUsedAt: expect.any(Number) }]);
});

it('stores only a fingerprint of the key and says so when the list is damaged', async () => {
  const key = await connect();
  const file = path.join(folder, 'state/agent-keys.json');
  expect(await fs.readFile(file, 'utf8')).not.toContain(key);
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  await fs.writeFile(file, '{');
  await expect(new AgentKeysService(config, users, mock<LoggerService>()).list(3)).rejects.toThrow('could not be read');
});

it('lets only a signed-in person with the password connect apps', async () => {
  const headers = { 'content-type': 'application/json', origin: base.slice(0, -4) };
  const create = (extra: Record<string, string>, password = 'right') =>
    fetch(`${base}/agent-access`, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify({ name: 'Claude', access: 'full', days: 90, password }),
    });
  const own = agentTickets.issue(3, 'POST', '/api/agent-access', agent);
  expect((await create({ authorization: own })).status).toBe(403);
  expect((await create({ authorization: `Bearer ${await connect('full')}` })).status).toBe(401);
  expect((await create({ 'x-test-session': '1' }, 'wrong')).ok).toBe(false);
  const created = (await (await create({ 'x-test-session': '1' })).json()) as { key: string };
  expect((await send(created.key, request('ping'))).status).toBe(200);
});

it('lets a ticket open one route once', () => {
  const ticket = agentTickets.issue(3, 'GET', '/api/apps/a:b', agent);
  expect(agentTickets.consume(ticket, 'DELETE', '/api/apps/a:b')).toBeUndefined();
  expect(agentTickets.consume(ticket, 'GET', '/api/apps/a:b')).toBeUndefined();
  const next = agentTickets.issue(3, 'GET', '/api/apps/a:b', agent);
  expect(agentTickets.consume(next, 'GET', '/api/apps/a:b')).toEqual({ userId: 3, agent });
});
