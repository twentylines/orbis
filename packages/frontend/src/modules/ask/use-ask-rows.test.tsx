import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import type { KnownApp } from './ask-row';
import { useAskRows } from './use-ask-rows';

const far: KnownApp = {
  key: 'jellyfin:store@harbor',
  urn: 'jellyfin:store',
  name: 'Jellyfin',
  status: 'running',
  detail: 'Harbor',
  icon: null,
  path: '/apps/jellyfin',
  place: 'Harbor',
  request: { urn: 'jellyfin:store', name: 'Jellyfin', launchUrl: 'http://harbor:8200' },
};
const world = vi.hoisted(() => ({ apps: [] as KnownApp[] }));
vi.mock('./use-ask-world', () => ({
  useAskWorld: () => ({
    world: { apps: world.apps.map(({ key, name }) => ({ key, name, kind: 'paired', verbs: ['manage', 'logs'] })), places: [], values: [] },
    known: new Map(world.apps.map((app) => [app.key, app])),
    settings: new Map(),
    sections: new Map(),
    pending: false,
  }),
}));
vi.mock('./use-ask-readings', () => ({ useAskReadings: () => ({}) }));
vi.mock('@/modules/themes/active-look', () => ({ useDecided: () => new Set() }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { locale: 'en' }, userSettings: { timeZone: 'UTC' } }) }));
vi.mock('@/desktop/containers', () => ({ useContainerTelemetry: () => ({ data: undefined }) }));
vi.mock('@/desktop/app-launcher', () => ({ useOpenedApps: () => ({}) }));
vi.mock('@/desktop/preferences', () => ({
  useDesktopPreferences: () => ({ preferences: { colours: { presets: [] } }, resolvedMode: 'dark', update: vi.fn() }),
}));
vi.mock('@/desktop/search-calculator-result', () => ({ useSearchCalculation: () => undefined }));
vi.mock('@/desktop/use-colour-presets', () => ({ useColourPresets: () => ({ isShown: () => false, choose: vi.fn() }) }));
vi.mock('@/modules/settings/hooks/use-setting-toggles', () => ({ useSettingToggles: () => ({}) }));

const client = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

it('keeps what an app on a paired server can do beside it, so Enter opens the app', () => {
  world.apps = [far];
  const { result } = renderHook(() => useAskRows('jellyfin', 'all', true), { wrapper });
  const ordered = [...result.current.rows.filter(({ place }) => !place), ...result.current.rows.filter(({ place }) => place)];
  expect(ordered[0]?.id).toBe(far.key);
  expect(result.current.rows.filter(({ id }) => id.endsWith(far.key)).every(({ place }) => place === 'Harbor')).toBe(true);
});

it('tells finished answers that an app moved to another address', () => {
  world.apps = [far];
  const { result, rerender } = renderHook(() => useAskRows('', 'all', true), { wrapper });
  const before = result.current.names;
  world.apps = [{ ...far, request: { ...far.request, urn: far.urn, name: far.name, launchUrl: 'http://harbor:8300' } }];
  rerender();
  expect(result.current.names).not.toBe(before);
  expect(result.current.launchOf(far.key)?.launchUrl).toBe('http://harbor:8300');
});
