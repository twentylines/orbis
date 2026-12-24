import { afterEach, expect, test } from 'bun:test';
import { buildPreloadScript, collectPreloadAssets, injectPreloadHead, parseRouteManifest } from '../../scripts/preload-assets';
import { clearStartupData, prepareStartupData, takeStartupClient } from './startup-data';
import type { UserContextDto } from '@/api-client';

function runPreloadScript(
  script: string,
  env: {
    pathname?: string;
    search?: string;
    cookie?: string;
    localStorage?: Record<string, string>;
    sessionStorage?: Record<string, string>;
    languages?: string[];
    language?: string;
    htmlLang?: string;
    storageThrows?: boolean;
  },
) {
  const links: Array<{ rel: string; as: string; crossOrigin: string; href: string }> = [];
  const makeStorage = (entries: Record<string, string> = {}) => ({
    getItem(key: string) {
      if (env.storageThrows) throw new Error('blocked');
      return Object.hasOwn(entries, key) ? entries[key] : null;
    },
  });
  const doc = {
    cookie: env.cookie ?? '',
    documentElement: { getAttribute: (name: string) => (name === 'lang' ? (env.htmlLang ?? null) : null) },
    createElement: () => ({ rel: '', as: '', crossOrigin: '', href: '' }),
    head: { append: (link: { rel: string; as: string; crossOrigin: string; href: string }) => links.push(link) },
  };
  const fn = new Function('document', 'location', 'localStorage', 'sessionStorage', 'navigator', script);
  fn(doc, { pathname: env.pathname ?? '/apps', search: env.search ?? '' }, makeStorage(env.localStorage), makeStorage(env.sessionStorage), {
    languages: env.languages,
    language: env.language,
  });
  return links;
}

afterEach(() => {
  clearStartupData();
});

test('collectPreloadAssets derives assets from the build manifest and fails when empty or missing', () => {
  const manifest = parseRouteManifest(
    `window.__reactRouterManifest=${JSON.stringify({
      routes: {
        'components/routes/authenticated-route': {
          module: '/assets/auth-12345678.js',
          imports: ['/assets/shared-12345678.js', '/assets/listed-12345678.js'],
          css: ['/assets/auth-12345678.css'],
        },
        'modules/app/pages/installed-apps-layout': {
          module: '/assets/apps-layout-12345678.js',
          imports: ['/assets/shared-12345678.js'],
          css: ['/assets/apps-12345678.css'],
        },
        'my-apps': { module: '/assets/my-apps-12345678.js' },
      },
    })};`,
  );
  const html = '<html><head><link rel="modulepreload" href="/assets/listed-12345678.js"></head></html>';
  const { shell, apps } = collectPreloadAssets(manifest, html);
  expect(shell).toEqual(['/assets/auth-12345678.js', '/assets/shared-12345678.js', '/assets/auth-12345678.css']);
  expect(apps).toEqual(['/assets/apps-layout-12345678.js', '/assets/apps-12345678.css', '/assets/my-apps-12345678.js']);
  expect(injectPreloadHead(html, 'void 0')).toContain('<script data-orbis-preload>void 0</script></head>');

  expect(() => collectPreloadAssets({ routes: {} }, html)).toThrow();
  expect(() =>
    collectPreloadAssets(
      manifest,
      '<head><link href="/assets/auth-12345678.js"><link href="/assets/shared-12345678.js"><link href="/assets/listed-12345678.js"><link href="/assets/auth-12345678.css"></head>',
    ),
  ).toThrow();
  expect(() => injectPreloadHead('<html></html>', 'void 0')).toThrow();
});

test('preload script matches the detected i18next translation URL, drops unknown codes and skips auth or recovery routes', () => {
  const script = buildPreloadScript(['/assets/shell-12345678.js', '/assets/shell-12345678.css'], ['/assets/apps-12345678.js']);

  const englishApps = runPreloadScript(script, { pathname: '/apps', htmlLang: 'en' });
  expect(englishApps.map((link) => link.href)).toEqual([
    '/api/i18n/locales/translation/en.json',
    '/assets/shell-12345678.js',
    '/assets/shell-12345678.css',
    '/assets/apps-12345678.js',
  ]);
  expect(englishApps[0]).toEqual({
    rel: 'preload',
    as: 'fetch',
    crossOrigin: 'anonymous',
    href: '/api/i18n/locales/translation/en.json',
  });

  const german = runPreloadScript(script, { pathname: '/dashboard', localStorage: { i18nextLng: 'de-de' }, htmlLang: 'en' });
  expect(german.map((link) => link.href)).toEqual([
    '/api/i18n/locales/translation/de-DE.json',
    '/api/i18n/locales/translation/en.json',
    '/assets/shell-12345678.js',
    '/assets/shell-12345678.css',
  ]);

  const query = runPreloadScript(script, { pathname: '/dashboard', search: '?lng=fr', localStorage: { i18nextLng: 'de-DE' } });
  expect(query.map((link) => link.href)).toContain('/api/i18n/locales/translation/fr.json');

  const blockedStorage = runPreloadScript(script, { pathname: '/dashboard', storageThrows: true, languages: ['ja-JP'] });
  expect(blockedStorage.map((link) => link.href)).toContain('/api/i18n/locales/translation/ja-JP.json');

  const unknownLang = runPreloadScript(script, { pathname: '/dashboard', search: '?lng=../secret', htmlLang: 'en' });
  expect(unknownLang.some((link) => link.href.includes('/api/i18n/'))).toBe(false);

  const ciMode = runPreloadScript(script, { pathname: '/dashboard', search: '?lng=cimode', htmlLang: 'en' });
  expect(ciMode.some((link) => link.href.includes('/api/i18n/'))).toBe(false);

  for (const path of ['/login', '/register', '/reset-password', '/playground', '/recovery', '/recovery/']) {
    const links = runPreloadScript(script, { pathname: path, htmlLang: 'en' });
    expect(links.some((link) => link.href.startsWith('/assets/'))).toBe(false);
  }
});

test('startup data only serves the matching logged-in session and discards stale or signed-out caches', async () => {
  const sessionA = {
    isLoggedIn: true,
    isConfigured: true,
    isGuestDashboardEnabled: false,
    allowAutoThemes: true,
    allowErrorMonitoring: false,
  } as unknown as UserContextDto;
  const sessionB = { ...sessionA };
  const controller = new AbortController();
  controller.abort();
  await prepareStartupData(sessionA, '/apps', controller.signal);
  expect(takeStartupClient({ data: sessionA, at: Date.now() })).toBeUndefined();

  await prepareStartupData({ ...sessionA, isLoggedIn: false }, '/apps');
  expect(takeStartupClient({ data: sessionA, at: Date.now() })).toBeUndefined();

  await prepareStartupData(sessionA, '/dashboard');
  expect(takeStartupClient({ data: sessionB, at: Date.now() })).toBeUndefined();
});
