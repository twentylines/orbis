import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ConfigurationService } from '@/core/config/configuration.service';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { LoggerService } from '@/core/logger/logger.service';
import { type AgentApi, apiPath } from '@/modules/agent-access/agent-api';
import { checkInput, ToolError } from '@/modules/agent-access/agent-input';
import { agentTools } from '@/modules/agent-access/agent-tools';
import { AppsService } from '@/modules/apps/apps.service';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { WidgetEntry, WidgetReview } from '@runtipi/common/schemas/widgets';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { OwnSourcesService } from '../own-sources.service';
import { WidgetLibraryService } from '../widget-library.service';
import { WidgetPlacesService } from '../widget-places.service';
import { WidgetSourcesService } from '../widget-sources.service';
import { WidgetsController } from '../widgets.controller';

type Who = 'person' | 'ai' | 'guest';
let folder: string;
let server: INestApplication;
let base: string;
let demo: http.Server;
let answer: http.RequestListener;
const asked = vi.fn();
const written: string[] = [];
const sources = mock<WidgetSourcesService>();
const apps = mock<AppsService>();
const secret = 'sk-very-secret';

beforeEach(async () => {
  vi.resetAllMocks();
  written.length = 0;
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-widgets-'));
  answer = (request, response) => {
    asked(request.url, request.headers['x-key']);
    response.end(JSON.stringify({ price: 12, private: 'not for anybody' }));
  };
  demo = http.createServer((request, response) => answer(request, response));
  await new Promise<void>((resolve) => demo.listen(0, '127.0.0.1', resolve));
  const installed = (urn: string, status = 'running'): Awaited<ReturnType<AppsService['getInstalledApps']>>[number] =>
    fromAny({
      app: { status, openPort: true, port: (demo.address() as AddressInfo).port },
      info: { urn, name: 'Demo', available: true },
      metadata: {},
    });
  apps.getInstalledApps.mockResolvedValue([installed('demo:store'), installed('demo:other', 'stopped')]);
  const config = fromPartial<ConfigurationService>({
    get: (key: string) => fromAny(key === 'directories' ? { dataDir: folder, appDir: path.resolve(import.meta.dirname, '../../../..') } : 'jwt'),
    getConfig: () => fromAny({ internalIp: '127.0.0.1', userSettings: {} }),
  });
  const log = (...message: unknown[]) => void written.push(message.map(String).join(' '));
  const module = await Test.createTestingModule({
    controllers: [WidgetsController],
    providers: [
      WidgetLibraryService,
      WidgetPlacesService,
      OwnSourcesService,
      EncryptionService,
      { provide: WidgetSourcesService, useValue: sources },
      { provide: AppsService, useValue: apps },
      { provide: ConfigurationService, useValue: config },
      { provide: LoggerService, useValue: { error: log, warn: log, info: log, debug: log } },
    ],
  }).compile();
  server = module.createNestApplication({ logger: false });
  server.use((request: Request, _response: Response, next: NextFunction) => {
    const who = request.headers['x-who'] as Who;
    Object.assign(request, {
      user: { id: who === 'guest' ? 2 : 1, operator: who !== 'guest' },
      authMethod: 'session',
      ...(who === 'ai' ? {} : { dashboardSessionId: 'browser' }),
    });
    next();
  });
  await server.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(server.getHttpServer().address() as AddressInfo).port}`;
});
afterEach(async () => {
  await server.close();
  await new Promise((resolve) => demo.close(resolve));
  await fs.rm(folder, { recursive: true });
});

const files = (manifest: object = {}, template = '<p>{own.price}</p>') => ({
  'widget.json': JSON.stringify({ api: 1, id: 'rate', name: 'Rate', version: '1.0.0', sizes: ['small'], ...manifest }),
  'template.html': template,
});
const source = (change: object = {}) => ({
  app: 'demo',
  path: '/price',
  every: 60,
  secret: { label: 'API key', header: 'X-Key' },
  values: { price: { type: 'number', from: 'price' } },
  ...change,
});
async function call<Answer = Record<string, unknown>>(who: Who, method: string, url: string, body?: unknown) {
  const form = body instanceof FormData;
  const response = await fetch(`${base}/widgets${url}`, {
    method,
    headers: { 'x-who': who, origin: base, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  written.push(text);
  return { status: response.status, body: JSON.parse(text || 'null') as Answer };
}
const draft = async (who: Who = 'person', manifest: object = { source: source() }) =>
  (await call<{ digest: string }>(who, 'POST', '/drafts', { files: files(manifest) })).body.digest;
const approve = (digest: string, choice: object = { app: 'demo:store', secret }, who: Who = 'person') =>
  call<{ message?: string }>(who, 'POST', '/drafts/rate/approve', { digest, ...choice });
const data = async (who: Who = 'guest') =>
  (await call<{ reading: { state: string; reason?: string; values: object } }>(who, 'GET', '/own/rate/data')).body.reading;

it('lets an AI write a draft that does nothing until a person approves exactly that draft', async () => {
  const digest = await draft('ai');
  expect((await call('ai', 'GET', '/own/rate/data')).status).toBe(404);
  expect((await call('guest', 'GET', '/own/rate')).status).toBe(404);
  const { body: review } = await call<WidgetReview>('ai', 'GET', '/drafts/rate');
  expect(review).toMatchObject({
    ok: true,
    from: 'ai',
    digest,
    source: { app: 'demo', path: '/price', changed: true, secretKept: false, apps: [{ app: 'demo:store' }, { app: 'demo:other' }] },
  });
  for (const who of ['ai', 'guest'] as const) {
    expect((await approve(digest, undefined, who)).status).toBe(403);
    expect((await call(who, 'DELETE', '/own/rate')).status).toBe(403);
  }
  const changed = await draft('ai', { source: source({ path: '/everything' }) });
  expect(await approve(digest)).toMatchObject({ status: 409, body: { message: expect.stringContaining('changed meanwhile') } });
  expect(asked).not.toHaveBeenCalled();
  expect((await approve(changed)).status).toBe(201);
  expect(await data()).toMatchObject({ state: 'ready', values: { 'own.price': 12 } });
  expect(asked).toHaveBeenCalledWith('/everything', secret);
});

it('reads one address for everybody, and only the named values', async () => {
  await approve(await draft());
  const readings = await Promise.all([data('guest'), data('person'), data('ai')]);
  expect(readings.map(({ values }) => values)).toEqual([{ 'own.price': 12 }, { 'own.price': 12 }, { 'own.price': 12 }]);
  expect(asked).toHaveBeenCalledOnce();
});

it('never shows the secret again, and never sends it to a new address', async () => {
  await approve(await draft());
  await data();
  // Another look, same address: nothing to enter again.
  const look = await draft('ai', { source: source(), description: 'Nicer' });
  expect((await call<WidgetReview>('person', 'GET', '/drafts/rate')).body.source).toMatchObject({ changed: false, secretKept: true });
  expect((await approve(look, { app: 'demo:store' })).status).toBe(201);
  await data();
  expect(asked).toHaveBeenLastCalledWith('/price', secret);
  for (const change of [{ path: '/other' }, { secret: { label: 'API key', header: 'X-Other' } }]) {
    const digest = await draft('ai', { source: source(change) });
    expect((await call<WidgetReview>('person', 'GET', '/drafts/rate')).body.source).toMatchObject({ changed: true, secretKept: false });
    expect(await approve(digest, { app: 'demo:store' })).toMatchObject({ status: 400, body: { message: 'Enter "API key" for this widget.' } });
  }
  expect((await approve(await draft(), { app: 'demo:other' })).status).toBe(400);
  await call('person', 'GET', '/');
  await call('person', 'GET', '/own/rate/files');
  await call('person', 'GET', '/own/rate/files?version=draft');
  const stored = await fs.readFile(path.join(folder, 'state/widgets/own/rate.json'), 'utf8');
  expect(`${written.join('\n')}${stored}`).not.toContain(secret);
  expect((await fs.stat(path.join(folder, 'state/widgets/own/rate.json'))).mode & 0o077).toBe(0);
});

it('asks for the secret again when the files came from another server', async () => {
  await approve(await draft());
  const file = path.join(folder, 'state/widgets/own/rate.json');
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  stored.active.secret.salt = 'another';
  await fs.writeFile(file, JSON.stringify(stored));
  expect(await data()).toMatchObject({ state: 'failed', reason: expect.stringContaining('Open the widget with Edit and enter it again.') });
  expect(asked).not.toHaveBeenCalled();
  const digest = await draft();
  expect((await call<WidgetReview>('person', 'GET', '/drafts/rate')).body.source).toMatchObject({ secretKept: false });
  expect((await approve(digest, { app: 'demo:store' })).status).toBe(400);
  expect((await approve(digest)).status).toBe(201);
  expect(await data()).toMatchObject({ state: 'ready' });
});

it('asks only the app the person chose, and says when it is stopped or gone', async () => {
  const digest = await draft();
  expect((await approve(digest, { app: 'passwords:store', secret })).status).toBe(400);
  expect((await approve(digest, { secret })).status).toBe(400);
  expect((await approve(digest, { app: 'demo:other', secret })).status).toBe(201);
  expect(await data()).toMatchObject({ state: 'failed', reason: 'Demo is not running. Start it to see this widget.' });
  expect(asked).not.toHaveBeenCalled();
});

it('stops asking the moment a widget is removed', async () => {
  await approve(await draft());
  await data();
  expect((await call('person', 'DELETE', '/own/rate')).status).toBe(200);
  expect((await call('guest', 'GET', '/own/rate/data')).status).toBe(404);
  expect(asked).toHaveBeenCalledOnce();
  expect(await fs.readdir(path.join(folder, 'state/widgets/own'))).toEqual([]);
});

it('keeps a draft with mistakes for the next edit but never activates it', async () => {
  const { body } = await call<{ saved: boolean; ok: boolean; digest: string }>('ai', 'POST', '/drafts', { files: files({}, '<script>x</script>') });
  expect(body).toMatchObject({ saved: true, ok: false });
  expect(await approve(body.digest)).toMatchObject({ status: 400, body: { message: 'Correct the mistakes in this widget first.' } });
  expect((await call('ai', 'POST', '/drafts', { files: { 'template.html': 'x' } })).body).toMatchObject({ saved: false });
  expect((await call('ai', 'POST', '/drafts', { files: files({ id: 'clock' }) })).status).toBe(409);
  expect((await call('guest', 'POST', '/drafts', { files: files() })).status).toBe(403);
});

it('takes a folder with pictures, and keeps them when only the text is sent again', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const template = '<img src="assets/dot.png" alt="">';
  const form = new FormData();
  for (const [name, text] of Object.entries(files({}, template))) form.append(name, new Blob([text]), 'file');
  form.append('assets/dot.png', new Blob([png]), 'dot.png');
  const saved = await call<{ digest: string }>('person', 'POST', '/drafts', form);
  expect(saved.body).toMatchObject({ saved: true, ok: true });
  const next = { files: files({ version: '1.0.1' }, template), replaces: saved.body.digest };
  expect((await call('ai', 'POST', '/drafts', next)).body).toMatchObject({ saved: true, ok: true });
  const picture = (query: string, who: Who) => fetch(`${base}/widgets/own/rate/assets/dot.png${query}`, { headers: { 'x-who': who } });
  expect((await picture('', 'person')).status).toBe(404);
  expect((await picture('?version=draft', 'guest')).status).toBe(403);
  const shown = await picture('?version=draft', 'person');
  expect(shown.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await shown.arrayBuffer())).toEqual(png);
  expect((await fetch(`${base}/widgets/own/rate/assets/..%2Fwidget.json?version=draft`, { headers: { 'x-who': 'person' } })).status).toBe(404);
});

it('offers the widgets of Orbis, all without a mistake, in every size', async () => {
  const { body } = await call<{ widgets: WidgetEntry[]; manage: boolean }>('guest', 'GET', '/');
  expect(body.manage).toBe(false);
  expect(body.widgets.map(({ id }) => id).sort()).toEqual([
    'ai-usage',
    'apps-running',
    'available-updates',
    'clock',
    'disks',
    'recent-tasks',
    'system-load',
  ]);
  for (const { id, active, builtin } of body.widgets) {
    expect({ id, ok: active?.ok, builtin }).toEqual({ id, ok: true, builtin: true });
    const read = async (name: string) => fs.readFile(path.resolve(import.meta.dirname, '../../../../assets/widgets', id, name), 'utf8');
    const checked = await call<{ messages: unknown[]; preview: Record<string, string> }>('ai', 'POST', '/check', {
      files: { 'widget.json': await read('widget.json'), 'template.html': await read('template.html'), 'widget.css': await read('widget.css') },
    });
    expect(checked.body.messages).toEqual([]);
    expect(Object.keys(checked.body.preview)).toEqual(active?.manifest?.sizes);
    for (const text of Object.values(checked.body.preview)) expect(text).toMatch(/\w/);
  }
  expect((await call('person', 'GET', '/own/clock/data')).body).toEqual({ reading: null });
});

it('shows the use of AI tools to operators only', async () => {
  sources.read.mockResolvedValue({ state: 'ready', at: 1, every: 1, values: {}, lists: {} });
  expect((await call('guest', 'GET', '/sources/ai-usage')).status).toBe(403);
  expect((await call('person', 'GET', '/sources/ai-usage')).status).toBe(200);
  expect((await call('guest', 'GET', '/sources/system')).status).toBe(200);
  expect((await call('guest', 'GET', '/sources/constructor')).status).toBe(404);
  const { body } = await call<{ sources: { name: string; values: object }[] }>('ai', 'GET', '/sources');
  expect(body.sources.find(({ name }) => name === 'disks')).toMatchObject({ values: { 'storage.free': { type: 'bytes' } }, lists: { disks: {} } });
});

it('keeps the widgets of each account apart and survives a damaged file', async () => {
  const widgets = [{ key: 'abcdefgh', widget: 'clock', size: 'small' }];
  expect((await call('person', 'PUT', '/places/home', { widgets, order: ['w:abcdefgh', 'applications'] })).status).toBe(200);
  expect((await call('guest', 'GET', '/places')).body).toEqual({ places: {} });
  expect((await call('person', 'GET', '/places')).body).toEqual({ places: { home: { widgets, order: ['w:abcdefgh', 'applications'] } } });
  expect((await call('person', 'PUT', '/places/bar', { widgets })).status).toBe(400);
  expect((await call('person', 'PUT', '/places/roof', { widgets })).status).toBe(404);
  expect((await call('person', 'PUT', '/places/home', { widgets: [...widgets, ...widgets] })).status).toBe(400);
  await fs.writeFile(path.join(folder, 'state/widgets/places/1.json'), '{');
  expect((await call('person', 'GET', '/places')).body).toEqual({ places: {} });
  expect((await call('person', 'PUT', '/places/bar', { widgets: [{ ...widgets[0], size: 'bar' }] })).status).toBe(200);
});

it('gives AI apps the same functions as tools, up to a draft', async () => {
  const send = async (method: string, route: string, values?: Record<string, unknown>, query?: Record<string, string>, body?: unknown) => {
    const response = await fetch(base + apiPath(route, values, query).replace('/api', ''), {
      method,
      headers: { 'x-who': 'ai', origin: base, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const parsed: unknown = response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
    if (!response.ok) throw new ToolError((parsed as { message: string }).message);
    return parsed;
  };
  const api = fromPartial<AgentApi>({
    get: (route: string, values?: Record<string, unknown>, query?: Record<string, string>) => send('GET', route, values, query),
    post: (route: string, values?: Record<string, unknown>, body: unknown = {}) => send('POST', route, values, undefined, body),
  });
  const use = async (name: string, input: Record<string, unknown> = {}) => {
    const tool = agentTools[name];
    if (!tool) throw new Error(`There is no tool ${name}.`);
    return tool.run(checkInput(input, tool.input ?? {}, tool.required), fromPartial({ api }));
  };
  const text = files({ data: ['cpu.percent'] }, '<p>Processor {cpu.percent}</p>');
  expect(await use('get_widget_guide')).toMatchObject({ sources: expect.any(Array), reference: expect.stringContaining('widget.json') });
  expect(await use('check_widget', { files: text })).toEqual({ ok: true, messages: [], preview: { small: 'Processor 23%' } });
  expect(await fs.readdir(path.join(folder, 'state')).catch(() => [])).toEqual([]);

  const own = await draft('person', {});
  await expect(use('save_widget_draft', { files: text })).rejects.toThrow('A person is working on a draft of "rate".');
  expect(await use('get_widget', { id: 'rate', version: 'draft' })).toMatchObject({ digest: own, files: files(), pictures: [] });
  expect(await use('save_widget_draft', { files: text, replaces: own })).toMatchObject({
    saved: true,
    ok: true,
    id: 'rate',
    name: 'Rate',
    digest: expect.any(String),
  });
  expect(await use('list_widgets')).toContainEqual(expect.objectContaining({ id: 'rate', draft: expect.objectContaining({ from: 'ai' }) }));
  expect((await call('guest', 'GET', '/own/rate')).status).toBe(404);
  await expect(use('save_widget_draft', { files: { ...text, 'run.js': 'x' } })).rejects.toThrow('"files.run.js" is not known here.');
  expect(Object.keys(agentTools).filter((name) => /approve|widget/.test(name))).toEqual([
    'list_widgets',
    'get_widget_guide',
    'get_widget',
    'check_widget',
    'save_widget_draft',
  ]);
});
