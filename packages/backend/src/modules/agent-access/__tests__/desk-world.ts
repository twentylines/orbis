import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import type { WidgetEntry } from '@runtipi/common/schemas/widgets';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { DesktopPreferencesService } from '../../desktop-preferences/desktop-preferences.service';
import { LOOK_STEP_HEADER, LookChangesService } from '../../desktop-preferences/look-changes.service';
import { WidgetPlacesService } from '../../widgets/widget-places.service';
import type { AgentApi } from '../agent-api';
import { planOf } from '../agent-effects';
import { checkInput } from '../agent-input';
import { agentTools } from '../agent-tools';

type Values = Record<string, unknown>;
const widget = (id: string, name: string, data: string[] = []): WidgetEntry =>
  fromAny({ id, builtin: true, active: { digest: id, ok: true, manifest: { id, name, sizes: ['bar', 'small', 'medium', 'large'], data } } });
export const app = (urn: string, name: string, createdAt: number) => ({
  app: { id: createdAt, createdAt, status: 'running' },
  info: { urn, name },
  metadata: {},
});

/** The real services behind the routes that the tools use, without a server in between. */
export async function deskWorld() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-desk-'));
  const config = fromPartial<ConfigurationService>({ get: () => fromAny({ dataDir }) });
  const logger = fromAny<LoggerService, object>({ error: () => undefined });
  const preferences = new DesktopPreferencesService(config);
  const places = new WidgetPlacesService(config, logger);
  const changes = new LookChangesService(config, logger);
  const world = {
    preferences,
    places,
    changes,
    decides: [] as string[],
    bin: false,
    picture: undefined as string | undefined,
    installed: [app('jellyfin:orbis', 'Jellyfin', 1), app('immich:orbis', 'Immich', 2), app('vault:orbis', 'Vaultwarden', 3)],
    refuse: undefined as string | undefined,
    writes: [] as string[],
    answers: {} as Record<string, unknown>,
    clean: () => fs.rm(dataDir, { recursive: true, force: true }),
  };
  const lane = {
    available: true,
    problem: null as string | null,
    locked: false,
    keySaved: true,
    place: { folder: '/mnt/backup', state: 'ready', sameDisk: false, freeBytes: 5e11 },
    schedule: { every: 'never', day: 0, hour: 3, minute: 0 },
    zone: { name: 'Europe/Berlin', offsetMinutes: 60 },
    next: null as number | null,
    run: null as Values | null,
    restore: null as Values | null,
    moments: [] as Values[],
  };
  const files = [] as { moment: string; app: string; path: string; name: string; kind: string; size: number; changed: number }[];
  const history: Record<string, (body: Values) => unknown> = {
    '': () => {
      lane.run = { id: 'run-1', status: 'running', message: 'Saving Jellyfin.', percent: 12, createdAt: Date.now() };
      return lane;
    },
    '/schedule': (body) => {
      Object.assign(lane.schedule, body);
      lane.next = body.every === 'never' ? null : Date.now() + 3_600_000;
      return lane;
    },
    '/search': ({ moment, name }) => ({ items: files.filter((one) => one.moment === moment && one.name.includes(String(name))), more: false }),
    '/browse': ({ moment, app: urn, path: folder }) => ({
      items: files.filter((one) => one.moment === moment && one.app === urn && path.dirname(one.path) === (folder || '.')),
      more: false,
    }),
    '/check': ({ moment, app: urn, path: file }) => ({
      moment,
      app: urn ?? null,
      ...(file !== undefined && { path: file }),
      reviewId: 'checked',
      bytes: 2.5e9,
      apps: [{ urn, at: lane.moments.find(({ id }) => id === moment)?.at, bytes: 2.5e9, complete: true, replaces: true }],
      gone: [],
      notes: [],
    }),
    '/back': (body) => {
      lane.restore = {
        id: 'back-1',
        app: body.app,
        moment: body.moment,
        status: 'running',
        message: 'Putting Immich back.',
        percent: 0,
        canCancel: true,
      };
      return lane;
    },
  };
  const post = async (route: string, _values: unknown = {}, body: Values = {}) => {
    const answer = history[route.replace('/api', '').replace('/system-backups/history', '')];
    if (!answer) throw new Error(`No answer for ${route}`);
    world.writes.push(route.replace('/api', ''));
    return structuredClone(answer(body));
  };
  const get = async (route: string) => {
    if (Object.hasOwn(world.answers, route)) return world.answers[route];
    switch (route) {
      case '/desktop-preferences':
        return preferences.read(1);
      case '/desktop-preferences/onboarding':
        return { complete: true };
      case '/desktop-preferences/changes':
        return { steps: await changes.read(1) };
      case '/desktop-preferences/wallpaper/info':
        return world.picture ? { available: true, hash: world.picture } : { available: false };
      case '/themes/mine':
        return { theme: null, decides: world.decides, bin: world.bin };
      case '/widgets/places':
        return places.read(1);
      case '/widgets':
        return {
          widgets: [
            widget('ai-usage', 'AI usage', ['ai-tools']),
            widget('disks', 'Disks', ['disks']),
            widget('system-load', 'System load'),
            widget('clock', 'Clock'),
            widget('available-updates', 'Updates'),
          ],
        };
      case '/widgets/sources/:name':
        return { lists: { disks: [{ title: 'System' }, { title: 'Films' }] } };
      case '/apps/installed':
        return { installed: world.installed };
      case '/system-backups/history':
        return structuredClone(lane);
      case '/docker-apps':
        return { apps: [{ id: 'a'.repeat(64), name: 'photo-sorter' }] };
      case '/marketplace/apps/search':
        return { data: [{ urn: 'photoprism:orbis', name: 'PhotoPrism', short_desc: 'Photos', installed: false }] };
      case '/links':
        return { links: [{ id: 7, title: 'Router' }] };
      default:
        throw new Error(`No answer for ${route}`);
    }
  };
  const put = async (route: string, _values: unknown, body: unknown, headers: Record<string, string> = {}) => {
    if (world.refuse === route) throw new Error('Refused');
    world.writes.push(route);
    const step = headers[LOOK_STEP_HEADER];
    if (route === '/desktop-preferences')
      return preferences.write(1, fromAny(body), 'none', headers['x-orbis-unsplash-selection'], (before, after) =>
        changes.record(1, step, { preferences: before }, { preferences: after }),
      );
    const place = route.split('/').at(-1) ?? '';
    return places.save(1, place, body, headers['if-match'], (before, after) =>
      changes.record(1, step, { widgets: { [place]: before } }, { widgets: { [place]: after } }),
    );
  };
  const api = fromPartial<AgentApi>({
    get,
    put,
    post,
    call: async (method: string, route: string, body?: unknown) =>
      Object.hasOwn(world.answers, `${method} ${route}`)
        ? world.answers[`${method} ${route}`]
        : method === 'GET'
          ? get(route.replace('/api', ''))
          : method === 'POST'
            ? post(route, {}, body as Values)
            : put(route, {}, {}),
  });
  const context = fromAny<Parameters<(typeof agentTools)[string]['run']>[1], object>({ api, inside: true });
  return {
    ...world,
    world,
    lane,
    files,
    api,
    /** What the assistant does: the plan a person sees, and then the change itself. */
    use: async (name: string, input: Values = {}): Promise<Values> => {
      const tool = agentTools[name];
      if (!tool) throw new Error(`No tool ${name}`);
      checkInput(input, tool.input ?? {}, tool.required);
      if (tool.prepares !== true) await planOf(name, input, api);
      return (await tool.run(input, context)) as Values;
    },
    plan: (name: string, input: Values = {}) => planOf(name, input, api),
  };
}
