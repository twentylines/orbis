import { isRecord } from '@/common/values';
import type { AgentApi } from './agent-api';
import { ToolError } from './agent-input';
import type { InstalledApp, Tool } from './agent-tools';
import { orbisActions } from './orbis-actions';

type Named = Record<string, unknown>;
const list = async <T>(answer: Promise<unknown>, field: string): Promise<T[] | undefined> =>
  answer.then(
    (value) => (isRecord(value) && Array.isArray(value[field]) ? (value[field] as T[]) : undefined),
    () => undefined,
  );

/** Everything on this server that carries the words, each with the tool that goes on from there. */
async function search(text: string, api: AgentApi, context: Parameters<Tool['run']>[1]) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const fits = (...values: unknown[]) => {
    const all = values
      .filter((value) => typeof value === 'string')
      .join(' ')
      .toLowerCase();
    return words.every((word) => all.includes(word));
  };
  const [installed, docker, links, widgets, store, actions] = await Promise.all([
    list<InstalledApp>(api.get('/apps/installed'), 'installed'),
    list<Named>(api.get('/docker-apps'), 'apps'),
    list<Named>(api.get('/links'), 'links'),
    list<{ id: string; active?: { manifest?: { name?: string } } | null }>(api.get('/widgets'), 'widgets'),
    list<Named>(api.get('/marketplace/apps/search', undefined, { search: text, pageSize: 8 }), 'data'),
    Promise.resolve(orbisActions.list_orbis_actions?.run({ search: text }, context)) as Promise<{ action: string }[]>,
  ]);
  const groups = {
    apps: installed
      ?.filter(({ info }) => fits(info.name, info.urn))
      .map(({ app, info }) => ({ app: info.urn, name: info.name, status: app?.status, next: 'get_app' })),
    docker_apps: docker?.filter(({ name }) => fits(name)).map(({ id, name }) => ({ id, name, next: 'list_docker_apps' })),
    links: links?.filter(({ title, url }) => fits(title, url)).map(({ id, title }) => ({ id, title, next: 'list_links' })),
    widgets: widgets
      ?.filter(({ id, active }) => active && fits(id, active.manifest?.name))
      .map(({ id, active }) => ({ widget: id, name: active?.manifest?.name, next: 'change_home' })),
    in_the_store: store
      ?.filter(({ installed: has }) => !has)
      .map(({ urn, name, short_desc }) => ({ app: urn, name, short_desc, next: 'install_app' })),
    actions: actions.map(({ action }) => action),
  };
  const failed = Object.entries(groups).flatMap(([name, found]) => (found ? [] : [name]));
  const found = Object.fromEntries(Object.entries(groups).flatMap(([name, items]) => (items?.length ? [[name, items.slice(0, 12)]] : [])));
  return {
    ...found,
    ...(failed.length && { not_searched: `${failed.join(', ').replaceAll('_', ' ')} did not answer. Try again, or look with get_server.` }),
    ...(!Object.keys(found).length && {
      message: `Nothing here is called "${text}". Try one shorter word. Files in backups: search_memory_lane. Files of an app: list_orbis_actions with search files.`,
    }),
  };
}

export const searchTools: Record<string, Tool> = {
  search_orbis: {
    access: 'full',
    prepares: true,
    title: 'Search this server',
    description:
      'Finds anything by name when you do not know where it is: apps, Docker apps, links, widgets, apps of the stores and named actions. {text:"photos"}. Each result names the tool to go on with.',
    input: { text: { type: 'string', maxLength: 80 } },
    required: ['text'],
    run: (input, context) => {
      const text = String(input.text).trim();
      if (!text) throw new ToolError('Give a word to search for.');
      return search(text, context.api, context);
    },
  },
};
