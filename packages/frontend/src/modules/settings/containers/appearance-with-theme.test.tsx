import { lookParts, type LookPart } from '@runtipi/common/schemas/theme/decides';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { setLook, type ThemeOfLook } from '@/modules/themes/active-look';
import { searchSettings, settingApplies, settingsCatalogue } from '../helpers/settings-catalogue';
import { Appearance } from './appearance';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true }, userSettings: { advancedSettings: true } }) }));
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({ isLoggedIn: true, sessionAbortSignal: new AbortController().signal }) }));
vi.mock('@/desktop/preferences', async (load) => {
  const module = await load<typeof import('@/desktop/preferences')>();
  const display = () => ({
    preferences: module.defaultDesktopPreferences,
    resolvedMode: 'light',
    syncState: 'saved',
    update: () => undefined,
    updateAppearance: () => undefined,
  });
  return { ...module, useDesktopDisplay: display, useDesktopPreferences: display };
});

beforeAll(() => {
  vi.stubGlobal('CSS', { supports: () => true });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('Tests are offline.')));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  setLook(null);
});

const every = Object.keys(lookParts) as LookPart[];
const entries = settingsCatalogue.filter(({ section }) => section === 'customise');
function open(decides?: LookPart[]) {
  const theme = decides && ({ name: 'Hills', identity: 'hills', decides: new Set(decides), only: null } as unknown as ThemeOfLook);
  setLook(theme ? { id: 'hills', windows: false, categories: 'list', theme } : null);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Appearance />
      </MemoryRouter>
    </QueryClientProvider>,
  ).container;
}
const placeOf = (page: HTMLElement, { anchor, focus, controlLabel, fallbackControlLabel }: (typeof entries)[number]) => {
  const found = page.querySelector(`#${anchor}`);
  const section = found?.closest('section') ?? found;
  const labels = [controlLabel, fallbackControlLabel].filter((label) => label !== undefined);
  if (labels.length) return labels.some((label) => section?.textContent?.includes(label));
  return focus?.startsWith('[data-setting-focus') ? section?.querySelector(focus) : section;
};

it('says for every setting whether it works with every look or what a theme can take over', () => {
  for (const { id, look } of settingsCatalogue)
    expect(look === 'every' || [look].flat().every((part) => every.includes(part)), `${id} needs "look" in the settings catalogue`).toBe(true);
});

it.each([
  ['Orbis', undefined],
  ['a theme that only paints', ['palette', 'mode']],
  ['a theme with its own desktop', ['palette', 'wallpaper', 'glass', 'bars', 'spacing']],
  ['a theme that decides everything', every],
] as const)('%s: a setting is there when it works and gone when it does not', (_, parts) => {
  const decided = new Set<LookPart>(parts ?? []);
  const page = open(parts && [...parts]);
  for (const entry of entries) expect(Boolean(placeOf(page, entry)), entry.id).toBe(settingApplies(entry, decided));
  expect(page.textContent).not.toMatch(/fallback/i);
});

it.each(every)('nothing of "%s" is left when a theme decides it, and every section names its setting', (part) => {
  const before = open().querySelectorAll('.setting-card').length;
  cleanup();
  const page = open([part]);
  const known = new Set(entries.map(({ anchor }) => anchor));
  for (const section of page.querySelectorAll('.setting-card')) {
    if (section.closest('#setting-theme-packs') || section.closest('[data-theme-sound-settings]')) continue;
    const named = [...section.querySelectorAll('[id]'), section].some(({ id }) => known.has(id));
    expect(named, `"${section.querySelector('h2')?.textContent}" is not in the settings catalogue`).toBe(true);
    expect(section.children.length, section.querySelector('h2')?.textContent ?? '').toBeGreaterThan(1);
  }
  // A theme with colours of its own offers a copy to change them.
  if (part !== 'palette') expect(page.querySelectorAll('.setting-card:not([data-theme-sound-settings] *)').length).toBeLessThanOrEqual(before);
});

it('search does not offer what the theme decides', () => {
  const access = { operator: true, advanced: true };
  expect(searchSettings('wallpaper', access)[0]?.id).toBe('wallpaper');
  expect(searchSettings('wallpaper', { ...access, decided: new Set<LookPart>(['wallpaper']) }).some(({ look }) => look === 'wallpaper')).toBe(false);
  expect(searchSettings('theme', { ...access, decided: new Set(every) }).map(({ id }) => id)).toContain('theme-packs');
});
