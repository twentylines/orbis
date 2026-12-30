import Dockerode from 'dockerode';
import { AssistantAttachmentsController } from '../../assistant/assistant-attachments.controller';
import { AssistantService } from '../../assistant/assistant.service';
import { attachments } from '../../assistant/assistant-attachments';
import { collect, zip, inspectArchive } from '../../assistant/assistant-archive';
import { randomUUID } from 'node:crypto';
import { McpOperations } from '../mcp-operations';
import { DOCKERODE } from '../../docker/docker.module';
import { ClusterStateService } from '../../cluster/cluster-state.service';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { OrbisPowerController } from '@/modules/host-updates/orbis-power.controller';
import { HostUpdatesService } from '@/modules/host-updates/host-updates.service';
import { ThemeLocalGuard } from '@/modules/themes/themes.guard';
import { WidgetApproverGuard } from '@/modules/widgets/widgets.guard';
import { fullTools } from '../full-tools';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { type } from 'arktype';
import { appLaunchSchema } from '@runtipi/common/schemas';
import { isRecord } from '@/common/values';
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
import { FileInterceptor } from '@nestjs/platform-express';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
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

const officeDesktop = {
  serverName: 'Office',
  preset: 'graphite',
  density: 'compact',
  appLaunch: { mode: 'window', apps: {} },
  workspace: { order: ['applications', 'activity', 'storage', 'attention'], hidden: [], wide: [] },
};

@Controller()
@UseGuards(AuthGuard)
class DashboardRoutes {
  @Get('user-config/:urn')
  overrides() {
    return {};
  }

  @Put('user-config/:urn')
  saveOverrides() {
    received('saved');
    return {};
  }

  @Post('user-config/:urn/enable')
  enable(@Param('urn') urn: string) {
    received(urn);
    return {};
  }

  @Post('custom-apps/:urn/image')
  @UseInterceptors(FileInterceptor('image'))
  picture(@Param('urn') urn: string, @UploadedFile() file: { mimetype: string; buffer: Buffer }) {
    received(urn, file.mimetype, file.buffer);
    return { saved: true };
  }

  @Post('themes/drafts/:id/approve')
  @UseGuards(ThemeLocalGuard)
  approveTheme(@Param('id') id: string, @Body() body: unknown) {
    received(id, body);
    return { installed: true };
  }

  @Post('widgets/drafts/:id/approve')
  @UseGuards(WidgetApproverGuard)
  approveWidget(@Param('id') id: string, @Body() body: unknown) {
    received(id, body);
    return { approved: true, secret: 'hidden-value' };
  }

  @Get('widgets/places')
  places() {
    return { places: {}, revisions: { home: 'f'.repeat(32) } };
  }
  @Get('widgets')
  widgets() {
    return { widgets: [] };
  }
  @Put('widgets/places/:place')
  layout(@Req() request: Request, @Param('place') place: string, @Body() body: unknown) {
    received(place, request.headers['if-match'], body);
    return { saved: true };
  }

  @Post('app-lifecycle/:urn/jobs/:requestId/cancel')
  cancel(@Param('urn') urn: string, @Param('requestId') requestId: string) {
    received(urn, requestId);
    return { cancelled: true };
  }

  @Get('apps/installed')
  installedApps() {
    return { installed: [] };
  }

  @Get('desktop-preferences')
  preferences() {
    return officeDesktop;
  }

  @Get('desktop-preferences/onboarding')
  onboarding() {
    return { generation: 'first' };
  }

  @Put('desktop-preferences')
  savePreferences(@Req() request: Request, @Body() body: unknown) {
    if (isRecord(body) && isRecord(body.appLaunch)) {
      const checked = appLaunchSchema(body.appLaunch);
      if (checked instanceof type.errors) throw new BadRequestException(checked.summary.replace(/^/gm, 'appLaunch.'));
    }
    received(request.headers['x-orbis-reset-generation'], body);
    return body;
  }

  @Get('apps/:urn')
  app() {
    return {
      app: {
        id: 11,
        createdAt: 12,
        status: 'running',
        version: 1,
        port: 8080,
        openPort: false,
        domain: null,
        config: { USERNAME: 'me', LOGIN: 'hunter2', domain: null },
      },
      info,
      metadata: { latestVersion: 2 },
    };
  }

  @Patch('app-lifecycle/:urn/update-config')
  change(@Req() request: Request, @Param('urn') urn: string, @Body() body: unknown) {
    received(request.authMethod, request.user?.id, urn, body);
    return { requestId: 'task-1' };
  }

  @Get('themes/mine')
  chosenTheme() {
    return { theme: 'hills', decides: decided };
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

const decided: string[] = [];
const user = { id: 3, username: 'me', password: 'hash-1', operator: true };
let folder: string;
let app: NestExpressApplication;
let base: string;
let keys: AgentKeysService;
const users = mock<UserRepository>();
const auth = mock<AuthService>();
const docker = mock<DockerService>();
const config = mock<ConfigurationService>();
const cluster = mock<ClusterStateService>();

beforeEach(async () => {
  received.mockReset();
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-mcp-'));
  await fs.mkdir(path.join(folder, 'state'));
  config.get.mockImplementation((key) => fromAny(key === 'directories' ? { dataDir: folder, appDataDir: path.join(folder, 'apps') } : undefined));
  users.getUserById.mockImplementation(async (id) => (id === user.id ? fromPartial(user) : undefined));
  users.getUserDtoById.mockImplementation(async (id) => (id === user.id ? fromPartial(user) : undefined));
  auth.verifySensitiveAction.mockImplementation(async (_id, password) => {
    if (password !== 'right') throw new Error('wrong password');
    return fromPartial(user);
  });
  docker.getLogsSnapshot.mockResolvedValue({ text: 'ready\npassword=hunter2', truncated: false });
  vi.stubEnv('ORBIS_HOST_SOCKET', path.join(folder, 'host.sock'));
  const module = await Test.createTestingModule({
    controllers: [AssistantAttachmentsController, OrbisPowerController, McpController, AgentAccessController, DashboardRoutes],
    providers: [
      { provide: HostUpdatesService, useValue: new HostUpdatesService(fromAny({}), fromAny({})) },
      AgentKeysService,
      McpService,
      McpOperations,
      { provide: CacheService, useValue: mock<CacheService>() },
      { provide: AssistantService, useValue: { files: attachments(config) } },
      { provide: DOCKERODE, useValue: process.env.ORBIS_FILES_TEST_SOCKET ? new Dockerode({ socketPath: process.env.ORBIS_FILES_TEST_SOCKET }) : {} },
      { provide: ClusterStateService, useValue: cluster },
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
  vi.unstubAllEnvs();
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

it('keeps assistant-only tools out of external connections', async () => {
  const { key } = await keys.create(user, 'Claude', 'full', 30);
  const list = (await (await send(key, request('tools/list'))).json()) as { result: { tools: { name: string }[] } };
  const inside = Object.entries(agentTools).flatMap(([name, tool]) => (tool.inside ? [name] : []));
  inside.push('show_view');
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
  const found = JSON.parse((await call(key, 'get_theme', { id: 'hills', find: 'no such part' })).text);
  expect(found.rules).toBe('');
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

it('limits each external action to Full Control and never treats that as publishing permission', async () => {
  for (const access of ['view', 'manage', 'full'] as const) {
    const key = await connect(access);
    const { result } = (await (await send(key, request('tools/list'))).json()) as { result: { tools: { name: string; description: string }[] } };
    const names = result.tools.map((tool) => tool.name);
    expect(names.length).toBeLessThanOrEqual(11);
    const catalogue = JSON.parse((await call(key, 'list_orbis_actions')).text) as { action: string; description?: string }[];
    for (const name of Object.keys(fullTools))
      expect(
        catalogue.some((item) => item.action === `tool.${name}`),
        name,
      ).toBe(access === 'full');
    expect(names).not.toContain('publish_theme');
    if (access !== 'full') {
      for (const name of ['suspend_orbis', 'install_theme', 'install_widget', 'set_widget_layout'])
        expect((await call(key, name)).text).toContain('may not use');
    } else {
      expect(catalogue.find((t) => t.action === 'tool.suspend_orbis')?.description).toContain('MCP will disconnect');
    }
  }
  expect(received).not.toHaveBeenCalled();
});

it('queues only the confirmed action on the host socket and reports acceptance, rejection and old hosts', async () => {
  const key = await connect('full');
  const host = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const { action } = JSON.parse(text);
    received(req.method, req.url, JSON.parse(text));
    res.writeHead(response, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response === 202 ? { state: 'accepted', action } : { error: 'Wait for the backup.' }));
  });
  let response = 202;
  host.listen(path.join(folder, 'host.sock'));
  await once(host, 'listening');
  try {
    const route = '/api/host-updates/orbis/power';
    const direct = async (authorization: string) =>
      fetch(`${base}/host-updates/orbis/power`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'suspend' }),
      });
    expect((await direct(agentTickets.issue(user.id, 'POST', route, agent))).status).toBe(403);
    expect((await call(key, 'suspend_orbis')).error).toBe(true);
    expect((await call(key, 'suspend_orbis', { confirmation: 'Restart Orbis' })).error).toBe(true);
    expect((await call(key, 'suspend_orbis', { confirmation: 'Suspend Orbis', action: 'poweroff' })).error).toBe(true);
    expect(received).not.toHaveBeenCalled();
    for (const [name, confirmation, action] of [
      ['suspend_orbis', 'Suspend Orbis', 'suspend'],
      ['restart_orbis', 'Restart Orbis', 'restart'],
      ['shutdown_orbis', 'Shut down Orbis', 'shutdown'],
      ['shutdown_server', 'Shut down the server', 'poweroff'],
    ] as const) {
      const result = await call(key, name, { confirmation });
      expect(JSON.parse(result.text)).toMatchObject({ state: 'accepted', action, warning: expect.stringContaining('MCP will disconnect') });
      expect(received).toHaveBeenLastCalledWith('POST', '/v1/orbis/power', { action });
    }
    response = 409;
    expect(await call(key, 'suspend_orbis', { confirmation: 'Suspend Orbis' })).toMatchObject({
      error: true,
      text: expect.stringContaining('Wait for the backup.'),
    });
    response = 404;
    expect((await call(key, 'restart_orbis', { confirmation: 'Restart Orbis' })).text).toContain('Update the Orbis host service');
  } finally {
    host.close();
    await once(host, 'close');
  }
});

it('binds local approvals to a reviewed digest and layout writes to their revision', async () => {
  const key = await connect('full');
  const digest = 'a'.repeat(64);
  const replace = 'b'.repeat(64);
  expect((await call(key, 'install_theme', { id: 'hills', digest: 'old' })).error).toBe(true);
  expect((await call(key, 'install_widget', { id: '../hills', digest })).error).toBe(true);
  expect(received).not.toHaveBeenCalled();
  expect((await call(key, 'install_theme', { id: 'hills', digest, replace })).error).toBe(false);
  expect(received).toHaveBeenLastCalledWith('hills', { digest, replace });
  const widget = await call(key, 'install_widget', { id: 'rate', digest, app: 'demo:store', place: 'a' });
  expect(JSON.parse(widget.text)).toEqual({ approved: true, secret: '[hidden]' });
  expect(received).toHaveBeenLastCalledWith('rate', { digest, app: 'demo:store', place: 'a' });
  const layout = { widgets: [{ key: 'abcdefgh', widget: 'clock', size: 'small' }] };
  const revision = 'f'.repeat(32);
  expect((await call(key, 'set_widget_layout', { place: 'home', revision: '*', layout })).error).toBe(true);
  expect((await call(key, 'set_widget_layout', { place: 'home', revision, layout })).error).toBe(false);
  expect(received).toHaveBeenLastCalledWith('home', revision, layout);
});

it('only executes listed actions with the matching confirmation, parameters and method', async () => {
  const key = await connect('full');
  const listed = JSON.parse((await call(key, 'list_orbis_actions', { search: 'cancel app' })).text);
  expect(listed).toEqual([expect.objectContaining({ action: 'cancel_app_job', confirmationRequired: true, params: ['urn', 'requestId'] })]);
  const params = { urn: 'demo:store', requestId: 'job-1' };
  const action = 'cancel_app_job';
  for (const input of [
    { action, params },
    { action, params, confirmation: 'stop_all_apps' },
    { action, params: { ...params, urn: '../auth' }, confirmation: action },
    { action, params, confirmation: action, body: { extra: true } },
    { action, params, confirmation: action, query: { extra: 'test' } },
    { action: '__proto__' },
    { action: 'POST /auth' },
    { action: 'shutdown_server' },
  ])
    expect((await call(key, 'run_orbis_action', input)).error).toBe(true);
  expect(received).not.toHaveBeenCalled();
  expect((await call(key, 'run_orbis_action', { action, params, confirmation: action })).error).toBe(false);
  expect(received).toHaveBeenCalledExactlyOnceWith('demo:store', 'job-1');
});

it('keeps desktop changes tied to the loaded preferences and reset generation', async () => {
  const key = await connect('full');
  const { preferences, revision } = JSON.parse((await call(key, 'get_desktop_preferences')).text);
  preferences.density = 'comfortable';
  expect((await call(key, 'save_desktop_preferences', { preferences, revision: '0'.repeat(32) })).error).toBe(true);
  expect(received).not.toHaveBeenCalled();
  expect((await call(key, 'save_desktop_preferences', { preferences, revision })).error).toBe(false);
  expect(received).toHaveBeenCalledExactlyOnceWith('first', { ...officeDesktop, density: 'comfortable' });
});

it('saves one desktop change at the first attempt, and explains a wrong one', async () => {
  const key = await connect('full');
  const { revision, fields } = JSON.parse((await call(key, 'get_desktop_preferences')).text);
  expect(fields.appLaunch.properties.apps.additionalProperties.properties.bounds.required).toEqual(['height', 'width', 'x', 'y']);
  expect((await call(key, 'save_desktop_preferences', { preferences: { density: 'comfortable' }, revision })).error).toBe(false);
  expect(received).toHaveBeenCalledExactlyOnceWith('first', { ...officeDesktop, density: 'comfortable' });
  const apps = { 'notes:store': { x: 1, y: 2 } };
  const wrong = await call(key, 'save_desktop_preferences', { preferences: { appLaunch: { mode: 'window', apps } }, revision });
  expect(wrong.error).toBe(true);
  expect(wrong.text.split('\n')).toEqual([
    'Orbis did not understand all of this change, so nothing was saved.',
    'appLaunch.apps["notes:store"].x must be removed',
    'appLaunch.apps["notes:store"].y must be removed',
    expect.stringContaining('change_colours'),
  ]);
  expect((await call(key, 'save_desktop_preferences', { preferences: { accent: '#7c3aed' }, revision })).text).toContain(
    'accent is not a preference',
  );
});

it('leaves out what the theme decides, and keeps it as it was saved', async () => {
  const key = await connect('full');
  decided.push('spacing', 'nonsense');
  try {
    const { preferences, revision } = JSON.parse((await call(key, 'get_desktop_preferences')).text);
    const { density: _decided, ...others } = officeDesktop;
    const { wide: _unused, ...workspace } = officeDesktop.workspace;
    expect(preferences).toEqual({ ...others, workspace });
    expect((await call(key, 'save_desktop_preferences', { preferences: { serverName: 'Hall', density: 'comfortable' }, revision })).error).toBe(
      false,
    );
    expect(received).toHaveBeenCalledExactlyOnceWith('first', { ...officeDesktop, serverName: 'Hall' });
  } finally {
    decided.length = 0;
  }
});

it('rechecks the connection when a store download ends', async () => {
  const { key, id } = await keys.create(user, 'Store client', 'full', 30);
  const verified = await keys.verify(`Bearer ${key}`);
  expect(await verified?.fullControl?.()).toBe(true);
  await keys.remove(user.id, id);
  expect(await verified?.fullControl?.()).toBe(false);
  expect((await keys.verify(`Bearer ${await connect('manage')}`))?.fullControl).toBeUndefined();
});

const permission = (id: string, body: object) =>
  fetch(`${base}/agent-access/${id}/rights`, {
    method: 'PUT',
    headers: { origin: base.slice(0, -4), 'content-type': 'application/json', 'x-test-session': '1' },
    body: JSON.stringify(body),
  });

it('keeps Full Control operations separate per connection, off until verified and revocable', async () => {
  const { id, key } = await keys.create(user, 'Editor', 'full', 30);
  const other = await connect('full');
  const manage = await keys.create(user, 'Manager', 'manage', 30);
  const discover = async () => JSON.parse((await call(key, 'list_orbis_actions', { search: 'app_file' })).text);
  const args = { app: 'demo:store', path: 'settings.txt' };
  const read = () => call(key, 'run_orbis_action', { action: 'tool.read_app_file', body: args });
  expect(await discover()).toEqual([]);
  expect((await read()).error).toBe(true);
  expect((await permission(id, { appOperations: true })).ok).toBe(false);
  expect((await permission(id, { appOperations: true, serverCommands: true, password: 'right' })).ok).toBe(false);
  expect((await permission(manage.id, { appOperations: true, password: 'right' })).ok).toBe(false);
  expect((await permission(id, { appOperations: true, password: 'right' })).ok).toBe(true);
  expect((await read()).error).toBe(true);
  expect((await permission(id, { files: true, password: 'right' })).ok).toBe(true);
  expect(await discover()).toContainEqual(
    expect.objectContaining({ action: 'tool.read_app_file', bodySchema: expect.objectContaining({ required: ['app', 'path'] }) }),
  );
  expect((await call(other, 'read_app_file', args)).error).toBe(true);
  expect((await call(key, 'run_on_server', { command: 'date' })).error).toBe(true);
  const dir = path.join(folder, 'apps', 'store', 'demo');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, args.path), 'user=demo\npassword=private-marker');
  const result = await read();
  expect(result.error).toBe(false);
  expect(result.text).toContain('user=demo');
  expect(result.text).not.toContain('private-marker');
  expect((await call(key, 'read_app_file', { ...args, path: '../secrets' })).error).toBe(true);
  expect((await call(key, 'read_app_file', { ...args, path: 'app.env' })).error).toBe(true);
  const write = await call(key, 'write_app_file', { ...args, text: 'user=changed' });
  expect(write.error).toBe(false);
  expect(await fs.readFile(path.join(dir, JSON.parse(write.text).backup), 'utf8')).toContain('user=demo');
  const held = await keys.verify(`Bearer ${key}`);
  expect(await held?.fullControl?.('app-operations')).toBe(true);
  expect((await permission(id, { appOperations: false })).ok).toBe(true);
  expect(await held?.fullControl?.('app-operations')).toBe(false);
  expect((await read()).error).toBe(false);
  expect((await permission(id, { files: false })).ok).toBe(true);
  expect((await read()).error).toBe(true);
});

it('uses only the Host command endpoint after the independent server opt-in', async () => {
  const { key, id } = await keys.create(user, 'Console', 'full', 30);
  const host = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    received(req.method, req.url, JSON.parse(text));
    res.end(JSON.stringify({ exit: 0, output: 'ready\nAPI_KEY=private-marker' }));
  });
  host.listen(path.join(folder, 'host.sock'));
  await once(host, 'listening');
  try {
    expect((await permission(id, { serverCommands: true, password: 'right' })).ok).toBe(true);
    expect((await call(key, 'run_in_app', { command: 'date', app: 'demo:store' })).error).toBe(true);
    const read = { command: 'systemctl status systemd-resolved', access: 'read', reason: 'Check DNS' };
    expect((await call(key, 'run_on_server', { ...read, access: 'root', changes: 'Change service' })).error).toBe(true);
    expect((await call(key, 'run_on_server', { command: 'date', server: 'other' })).error).toBe(true);
    const result = await call(key, 'run_on_server', read);
    expect(result.error).toBe(false);
    expect(result.text).toContain('ready');
    expect(result.text).not.toContain('private-marker');
    expect((await permission(id, { appOperations: true, password: 'right' })).ok).toBe(true);
    expect((await permission(id, { files: true, password: 'right' })).ok).toBe(true);
    const catalogue = JSON.parse((await call(key, 'list_orbis_actions')).text);
    expect(catalogue).toContainEqual(expect.objectContaining({ action: 'tool.read_app_file', confirmationRequired: false }));
    expect(catalogue).toContainEqual(expect.objectContaining({ action: 'tool.run_on_server', confirmationRequired: true }));
    expect(received).toHaveBeenCalledExactlyOnceWith('POST', '/v2/assistant/command', read);
  } finally {
    host.close();
  }
});

it('never turns an external confirmation into a paired human decision', async () => {
  const { key, id } = await keys.create(user, 'Paired', 'full', 30);
  await keys.allow(3, id, 'app-operations', true);
  const peer = fromPartial<Awaited<ReturnType<ClusterStateService['read']>>['peers'][number]>({ id: 'peer' });
  cluster.read.mockResolvedValue(fromPartial({ peers: [peer] }));
  const card = { id: randomUUID(), state: 'waiting', approval: { tool: 'control_app', revision: 'seen' } };
  const args = { server: 'peer', tool: 'control_app', arguments: { app: 'demo:store', action: 'restart' } };
  const exchange = cluster.exchange.mockReset();
  exchange.mockResolvedValueOnce({ card, access: 'ask' }).mockResolvedValueOnce({});
  expect((await call(key, 'paired_app', args)).error).toBe(true);
  expect(exchange).toHaveBeenLastCalledWith(peer, expect.objectContaining({ op: 'stop' }));
  for (const requiresConfirmation of [true, undefined]) {
    exchange.mockResolvedValueOnce({ card, access: 'all', requiresConfirmation }).mockResolvedValueOnce({});
    expect((await call(key, 'paired_app', args)).error).toBe(true);
    expect(exchange).toHaveBeenLastCalledWith(peer, expect.objectContaining({ op: 'stop' }));
  }
  exchange.mockResolvedValueOnce({ card, access: 'all', requiresConfirmation: false }).mockResolvedValueOnce({ state: 'running' });
  expect((await call(key, 'paired_app', args)).error).toBe(false);
  expect(exchange).toHaveBeenLastCalledWith(peer, { action: 'assistant', op: 'execute', revision: 'seen', id: card.id, confirmed: false });
  expect((await call(key, 'paired_app', { ...args, tool: 'run_on_server' })).error).toBe(true);
  expect((await call(key, 'paired_result', { server: 'peer', id: randomUUID() })).error).toBe(true);
  expect(exchange).toHaveBeenCalledTimes(8);
});

it('does not accept a named dashboard proof or an arbitrary HTTP operation from an external key', async () => {
  const key = await connect('full');
  for (const action of [
    'restore_system_backup',
    'memory_lane_restore_server',
    'change_ai_right',
    'change_password',
    'cluster_assistant_access',
    'pairing_requests',
    'reset_server',
    'tool.run_orbis_action',
    'tool.change_settings',
    '/api/auth',
  ]) {
    expect((await call(key, 'run_orbis_action', { action, confirmation: action, body: {} })).error, action).toBe(true);
  }
  const response = await call(key, 'list_orbis_actions', { search: 'memory lane' });
  expect(response.text).toContain('schedule_memory_lane');
  expect(response.text).not.toContain('memory_lane_restore_server');
  expect(received).not.toHaveBeenCalled();
});

it('sends a JPEG as a multipart file to the custom app route', async () => {
  const key = await connect('full');
  const upload = (base64: string) =>
    call(key, 'run_orbis_action', {
      action: 'custom_app_image',
      confirmation: 'custom_app_image',
      params: { urn: 'demo:store' },
      body: { name: 'icon.jpg', base64 },
    });
  expect((await upload('aGVsbG8=')).error).toBe(true);
  const bytes = Buffer.from([255, 216, 255, 224, 0, 0, 255, 217]);
  expect((await upload(bytes.toString('base64'))).error).toBe(false);
  expect(received).toHaveBeenCalledExactlyOnceWith('demo:store', 'image/jpeg', bytes);
});

it('rejects a grant for a changed account and an expired dashboard session', async () => {
  const { id } = await keys.create(user, 'Old account', 'full', 30);
  user.password = 'hash-2';
  expect((await permission(id, { serverCommands: true, password: 'right' })).ok).toBe(false);
  const authorization = agentTickets.issue(user.id, 'GET', '/api/agent-access', { ...agent, dashboard: { sessionId: 'expired', privateLan: true } });
  expect((await fetch(`${base}/agent-access`, { headers: { authorization } })).ok).toBe(false);
});

it('disallows publishing for a view connection but still allows removal', async () => {
  const { id } = await keys.create(user, 'Viewer', 'view', 30);
  await expect(keys.allow(user.id, id, 'publish-themes', true)).rejects.toThrow('Manage');
  await keys.allow(user.id, id, 'publish-themes', false);
});

it('checks live app operations permission for every way to replace container configuration', async () => {
  const { id, key } = await keys.create(user, 'Editor', 'full', 30);
  const args = { app: 'demo:store', enabled: true };
  const route = (action: string) => call(key, 'run_orbis_action', { action, confirmation: action, body: args });
  const names = [
    'create_custom_app',
    'update_custom_app',
    'update_app_config',
    'sync_template',
    'prepare_adoption',
    'apply_adoption',
    'tool.set_app_overrides',
    'tool.add_app_store',
    'tool.restore_app_backup',
  ];
  const catalogue = JSON.parse((await call(key, 'list_orbis_actions')).text).map((item: { action: string }) => item.action);
  for (const name of names) {
    expect(catalogue).not.toContain(name);
    expect((await route(name)).text).toContain('Settings, Integrations, Permissions');
  }
  expect(catalogue).toContain('tool.get_app_overrides');
  expect((await call(key, 'set_app_overrides', args)).error).toBe(true);
  await keys.allow(user.id, id, 'app-operations', true);
  const held = await keys.verify(`Bearer ${key}`);
  expect((await route('tool.set_app_overrides')).error).toBe(false);
  await keys.allow(user.id, id, 'app-operations', false);
  if (!held) throw new Error();
  const stale = await app.get(McpService).run('set_app_overrides', args, { ...held, port: Number(new URL(base).port) });
  expect(stale.content[0]?.text).toContain('Settings, Integrations, Permissions');
  expect(received).toHaveBeenCalledExactlyOnceWith(args.app);
  const live = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  const changed = await app
    .get(McpService)
    .run('set_app_overrides', { ...args, env: 'A=1' }, { ...held, fullControl: live, port: Number(new URL(base).port) });
  expect(changed.content[0]?.text).toContain('Settings, Integrations, Permissions');
  expect(received.mock.calls).toEqual([[args.app], ['saved']]);
  expect(live.mock.calls).toEqual([['app-operations'], ['app-operations']]);
});

it('gives a read key a revocable download from a live app only after the files grant', async () => {
  const { id, key } = await keys.create(user, 'Reader', 'view', 30);
  const dir = path.join(folder, 'apps/store/demo/mods');
  await fs.mkdir(dir, { recursive: true });
  const signal = AbortSignal.timeout(10000);
  const jar = await collect(
    zip(
      [
        {
          name: 'fabric.mod.json',
          read: async function* () {
            yield Buffer.from('{"version":"1.2.3"}');
          },
        },
      ],
      signal,
    ),
  );
  await fs.writeFile(path.join(dir, 'example.jar'), jar);
  await fs.writeFile(path.join(dir, 'app.env'), 'never send');
  const input = { name: 'mods.zip', sources: [{ app: 'demo:store', path: 'mods', include: ['*.jar'] }] };
  expect((await call(key, 'offer_download', input)).error).toBe(true);
  expect((await permission(id, { files: true, password: 'right' })).ok).toBe(true);
  const catalogue = await call(key, 'list_orbis_actions', { search: 'files' });
  expect(catalogue.text).toContain('offer_download');
  expect((await call(key, 'list_orbis_actions', { search: 'servers' })).text).toContain('list_servers');
  const listed = await call(key, 'list_app_files', { app: 'demo:store', path: 'mods' });
  expect(listed.text).toContain('example.jar');
  expect(listed.text).not.toContain('app.env');
  const read = await call(key, 'read_app_file', { app: 'demo:store', path: 'mods/example.jar', member: 'fabric.mod.json' });
  expect(read.text).toContain('1.2.3');
  expect((await call(key, 'save_file', { app: 'demo:store', path: 'mods/another.jar', source: { url: 'https://example.test' } })).error).toBe(true);
  const response = await call(key, 'run_orbis_action', { action: 'tool.offer_download', body: input });
  expect(response.error, response.text).toBe(false);
  const url = JSON.parse(response.text).url;
  const result = await fetch(url);
  expect(result.status).toBe(200);
  const bytes = Buffer.from(await result.arrayBuffer());
  expect((await inspectArchive(bytes, signal, 'example.jar')).result).toEqual(jar);
  const editor = await keys.create(user, 'Writer', 'full', 30);
  expect((await permission(editor.id, { files: true, password: 'right' })).ok).toBe(true);
  const save = {
    action: 'tool.save_file',
    body: { app: 'demo:store', path: 'mods/metadata.json', source: { app: 'demo:store', path: 'mods/example.jar', member: 'fabric.mod.json' } },
  };
  expect((await call(editor.key, 'run_orbis_action', save)).error).toBe(true);
  const saved = await call(editor.key, 'run_orbis_action', { ...save, confirmation: save.action });
  expect(saved.error, saved.text).toBe(false);
  expect(await fs.readFile(path.join(dir, 'metadata.json'), 'utf8')).toBe('{"version":"1.2.3"}');
  await permission(id, { files: false });
  expect((await fetch(url)).status).toBe(404);
});

it.skipIf(!process.env.ORBIS_FILES_TEST_SOCKET)('downloads the live mod folder of an isolated Docker app', async () => {
  const { id, key } = await keys.create(user, 'Reader', 'view', 30);
  await keys.allow(user.id, id, 'files', true);
  const root = process.env.ORBIS_FILES_TEST_APPS ?? '';
  config.get.mockImplementation((k) => fromAny(k === 'directories' ? { dataDir: folder, appDataDir: root } : undefined));
  const source = { app: 'demo:store', path: 'mods' };
  const listing = await call(key, 'list_app_files', source);
  expect(listing.text).toContain('/data');
  const own = await call(key, 'read_app_file', { app: 'demo:store', container: true, service: 'server', path: 'opt/demo/container.txt' });
  expect(own.text).toContain('Test');
  const download = await call(key, 'offer_download', { name: 'mods.zip', sources: [{ ...source, include: ['*.jar'] }] });
  expect(download.error, download.text).toBe(false);
  const response = await fetch(JSON.parse(download.text).url);
  expect(response.status).toBe(200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const signal = AbortSignal.timeout(5000);
  const { files } = await inspectArchive(bytes, signal);
  expect(files).toHaveLength(3);
  for (const row of files)
    expect((await inspectArchive(bytes, signal, row.name)).result).toEqual(await fs.readFile(path.join(root, 'store/demo/mods', row.name)));
});
