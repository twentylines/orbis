import { expect, mock } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';

let mode = 'inherit';
let operator = true;
globalThis.fetch = (() => {
  throw new Error('Rendering must not request anything');
}) as unknown as typeof fetch;
mock.module('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 7, operator } }) }));
mock.module('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ frameworkAppearanceMode: mode }) }));
mock.module('@/desktop/window-visibility', () => ({ useWindowVisible: () => true }));
mock.module('./use-framework-catalogue', () => ({
  useFrameworkCatalogue: () => ({ data: { status: 'ready', catalogue: { themes: [] } }, error: '', refresh: () => undefined }),
}));
mock.module('./use-framework-packages', () => ({
  useFrameworkPackages: () => ({ data: { packages: [], runtimeAvailable: true }, busy: false, refresh: () => undefined }),
}));
mock.module('./framework-theme-store', () => ({ FrameworkThemeStore: () => <div className="theme-framework-store" /> }));
const { ThemeSetting, ThemeStore } = await import('./theme-packs-catalogue');
const render = (search = '') =>
  renderToStaticMarkup(
    <MemoryRouter>
      <ThemeSetting />
      <ThemeStore search={search} />
    </MemoryRouter>,
  );

for (const saved of ['inherit', 'default']) {
  mode = saved;
  const markup = render();
  expect(markup).toContain('Daymoon Engine · Default');
  expect(markup).toContain('No themes are available. Default is active.');
  expect(markup).toContain('theme-framework-store');
  expect(markup).not.toContain('Use Default');
  for (const retired of ['Alpine', 'Tideline', 'Woodland', '<img', 'role="alert"', 'Loading']) expect(markup).not.toContain(retired);
}
expect(render('missing')).toContain('No themes match your search.');
operator = false;
expect(render()).not.toContain('Refresh');
expect(render()).toContain('Default is active.');
operator = true;
mode = 'framework';
expect(render()).toContain('Daymoon Engine · Custom theme');
expect(render()).toContain('Use Default');
process.stdout.write('theme catalogue passed');
