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
    call: (method: string, route: string) => (method === 'GET' ? get(route.replace('/api', '')) : put(route, {}, {})),
  });
  const context = fromAny<Parameters<(typeof agentTools)[string]['run']>[1], object>({ api, inside: true });
  return {
    ...world,
    world,
    api,
    /** What the assistant does: the plan a person sees, and then the change itself. */
    use: async (name: string, input: Values = {}): Promise<Values> => {
      const tool = agentTools[name];
      if (!tool) throw new Error(`No tool ${name}`);
      checkInput(input, tool.input ?? {}, tool.required);
      if (tool.access !== 'view') await planOf(name, input, api);
      return (await tool.run(input, context)) as Values;
    },
    plan: (name: string, input: Values = {}) => planOf(name, input, api),
  };
}
