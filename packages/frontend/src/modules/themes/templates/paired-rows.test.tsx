import type { TemplateNode } from '@runtipi/common/schemas/theme/template';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { ClusterContext } from '@/desktop/cluster-context';
import AppQuestions from '@/modules/themes/shell/app-questions';
import { AskAppContext, type AppQuestion, useTemplateActions } from '@/modules/widgets/template-actions';
import { useState } from 'react';
import { useThemeScope } from './theme-scope';

const world = vi.hoisted(() => ({ operator: true, open: vi.fn(() => true), sent: [] as unknown[], away: false }));
vi.mock('@/context/app-context', () => ({
  useAppContext: () => ({ user: { id: 1, username: 'Alex', operator: world.operator }, userSettings: {}, assistantReady: false }),
}));
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({ sessionAbortSignal: new AbortController().signal }) }));
vi.mock('@/desktop/preferences', () => {
  const display = { preferences: { workspace: { pinnedApps: [] }, serverName: 'Attic', appearance: { timeFormat: '24h' } }, update: vi.fn() };
  return { useDesktopPreferences: () => display, useDesktopDisplay: () => display };
});
vi.mock('@/desktop/app-launcher', () => ({
  useAppLauncher: () => world.open,
  useOpenApps: () => ({ apps: [], openAs: () => false }),
  useOpenedApps: () => ({ 'hades/films:store': 5 }),
}));
vi.mock('@/desktop/platform-access-context', () => ({ usePlatformAccess: () => ({ restricted: false, status: { mode: 'lan' } }) }));
vi.mock('@/desktop/tasks', () => ({ useTasks: () => ({ data: { tasks: [] } }), taskIsActive: () => false }));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, init?: RequestInit) => {
    if (init?.body) {
      world.sent.push([url, JSON.parse(String(init.body))]);
      return Response.json({ accepted: true, requestId: 'one' });
    }
    return Response.json(url.includes('/hades/read/apps') ? inventory() : {});
  },
}));

const inventory = () => ({
  installed: [
    {
      app: {
        id: 7,
        createdAt: 70,
        status: 'stopped',
        version: 3,
        ignoredVersion: null,
        port: 8096,
        openPort: true,
        exposed: false,
        exposedLocal: false,
        domain: null,
      },
      info: { urn: 'films:store', name: 'Films', available: true, categories: ['media'], version: '10.9', port: 8096 },
      metadata: { latestVersion: 4 },
    },
    {
      app: {
        id: 8,
        createdAt: 80,
        status: 'running',
        version: 1,
        ignoredVersion: null,
        port: 8097,
        openPort: true,
        exposed: false,
        exposedLocal: false,
        domain: null,
      },
      info: { urn: 'music:store', name: 'Music', available: true, port: 8097 },
      metadata: { latestVersion: 1 },
    },
  ],
  addresses: { internalIp: '192.168.0.9', port: 80 },
  actions: ['start', 'stop', 'restart', 'update', 'uninstall', 'logs'],
  ...(world.away && { offline: { since: 1 } }),
});
const cluster = {
  data: {
    role: 'admin',
    localId: 'attic',
    servers: [
      { id: 'attic', name: 'Attic', url: '', role: 'admin', local: true },
      { id: 'hades', name: 'Hades', url: 'http://192.168.0.9', role: 'member', local: false, pairing: 'p' },
    ],
  },
};
const nodes = [
  { type: 'repeat', items: 'apps', children: [] },
  { type: 'repeat', items: 'frequent', children: [] },
] as unknown as TemplateNode[];
let press: ReturnType<typeof useTemplateActions>['press'];
let scope: ReturnType<typeof useThemeScope>;
function Look() {
  scope = useThemeScope(nodes);
  ({ press } = useTemplateActions());
  return null;
}
function World() {
  const [asked, ask] = useState<AppQuestion>();
  return (
    <AskAppContext.Provider value={ask}>
      <Look />
      {asked ? <AppQuestions question={asked} close={() => ask(undefined)} /> : null}
    </AskAppContext.Provider>
  );
}
const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(getInstalledAppsOptions().queryKey, { installed: [] });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ClusterContext.Provider value={cluster as never}>
          <World />
        </ClusterContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(scope.lists.apps).toHaveLength(2));
};
const can = (action: string, target: string) => Boolean(press({ action, target }));
const films = 'app:hades/films:store';
const music = 'app:hades/music:store';

beforeEach(() => {
  Object.assign(world, { operator: true, away: false, sent: [] });
  world.open.mockClear();
});
afterEach(cleanup);

test('a theme lists the apps of a paired server with its name, picture and version, also under what was opened last', async () => {
  await show();
  expect(scope.lists.apps?.[0]).toMatchObject({
    id: films,
    title: 'Films on Hades',
    icon: '/api/cluster/servers/hades/icon?pairing=p&urn=films%3Astore',
    status: 'stopped',
    update: true,
    version: '10.9',
    categoryId: 'media',
  });
  // An older Orbis sends no version and no category.
  expect(scope.lists.apps?.[1]).toMatchObject({ id: music, running: true, update: false, version: '1' });
  expect(scope.lists.frequent?.map(({ id }) => id)).toEqual([films]);
});

test('its actions go to the server the app is on, after the same question', async () => {
  await show();
  expect(can('start-app', films)).toBe(true);
  expect(can('stop-app', films)).toBe(false);
  expect(can('app-settings', films)).toBe(false);
  expect(can('delete-icon', films)).toBe(false);
  act(() => press({ action: 'open-app', target: music })?.());
  expect(world.open).toHaveBeenCalledWith(expect.objectContaining({ urn: 'hades/music:store', serverName: 'Hades' }));
  act(() => press({ action: 'stop-app', target: music })?.());
  await screen.findByRole('dialog');
  expect(world.sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  await waitFor(() => expect(world.sent).toHaveLength(1));
  const [[url, sent]] = world.sent as [[string, unknown]];
  expect(url).toContain('/servers/hades/command');
  expect(sent).toEqual({
    action: 'app',
    payload: { name: 'Music', command: { action: 'stop', urn: 'music:store', installation: { id: 8, createdAt: 80 } } },
  });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('nothing is offered on a server that is away, or to somebody who may not', async () => {
  world.away = true;
  await show();
  expect(scope.lists.apps?.[1]).toMatchObject({ state: 'Hades is offline', running: false });
  for (const action of ['start-app', 'stop-app', 'update-app', 'uninstall-app']) expect(can(action, music) || can(action, films)).toBe(false);
  cleanup();
  Object.assign(world, { away: false, operator: false });
  await show();
  expect(can('stop-app', music)).toBe(false);
  expect(can('open-app', music)).toBe(true);
});
