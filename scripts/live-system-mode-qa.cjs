// Published beta41 UI audit. Execution requires explicit opt-in, exact release pins and private owned inputs.
// Actual response bodies are unchanged; no browser mutation is forwarded.
const { parsePrivate, temporaryOutput, privateDirectory, privateWrite, parseCookies } = require('./qa-files.cjs');
const { settleNative, inspectSurface, appearanceGeometry, checkAppearance } = require('./qa-appearance.cjs');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { chromium } = require('@playwright/test');

const installRoot = process.env.ORBIS_QA_INSTALL_ROOT || '/opt/orbis-qa/install';
const ownedCookieFile = `${installRoot}/test-cookies.txt`;
const dockerContext = 'colima-runtipi-test';
const expectedTag = process.env.ORBIS_AUDIT_EXPECTED_TAG;
const readMethods = new Set(['GET', 'HEAD']);
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const { verifyCore } = require('./qa-host.cjs')(dockerContext, installRoot, hash);
const samePrivate = (actual, expected, message) => assert.ok(isDeepStrictEqual(actual, expected), message);

function readOwnedInput(file) {
  assert.ok(path.isAbsolute(file) && path.resolve(file) === file, 'Audit input must be an absolute normalized path');
  const stat = fs.lstatSync(file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid(), 'Audit input must be an owned regular file');
  const real = fs.realpathSync(file);
  if (file === ownedCookieFile) {
    assert.equal(real, file, 'Owned cookie path must not redirect');
    assert.equal(stat.mode & 0o077, 0, 'Owned cookies must remain private');
  } else {
    assert.ok(file.startsWith('/tmp/') && real.startsWith(`${fs.realpathSync('/tmp')}/`), 'Release manifest must remain under /tmp');
  }
  return fs.readFileSync(file, 'utf8');
}

async function scaleText(page, scale) {
  if (scale === 1) return;
  await page.evaluate((scale) => {
    const values = [...document.querySelectorAll('body,body *')]
      .filter((e) => e instanceof HTMLElement && !['SCRIPT', 'STYLE', 'LINK', 'META'].includes(e.tagName))
      .map((e) => ({
        e,
        font: Number.parseFloat(getComputedStyle(e).fontSize),
        line: getComputedStyle(e).lineHeight,
        original: ['font-size', 'line-height'].map((name) => [name, e.style.getPropertyValue(name), e.style.getPropertyPriority(name)]),
      }));
    window.__orbisSystemTextOriginals = values.map(({ e, original }) => [e, original]);
    for (const { e, font, line } of values) {
      if (Number.isFinite(font)) e.style.setProperty('font-size', `${font * scale}px`, 'important');
      if (line !== 'normal' && Number.isFinite(Number.parseFloat(line)))
        e.style.setProperty('line-height', `${Number.parseFloat(line) * scale}px`, 'important');
    }
  }, scale);
  await settleNative(page, '.desktop-settings');
}
async function restoreText(page) {
  if (page.isClosed()) return;
  await page.evaluate(() => {
    for (const [element, properties] of window.__orbisSystemTextOriginals || []) {
      if (!element.isConnected) continue;
      for (const [name, value, priority] of properties) {
        if (value) element.style.setProperty(name, value, priority);
        else element.style.removeProperty(name);
      }
    }
    delete window.__orbisSystemTextOriginals;
  });
}

async function loadedToast(page) {
  return page.evaluate(async () => {
    const assets = [...new Set(performance.getEntriesByType('resource').map((entry) => entry.name))].filter((name) => {
      const url = new URL(name);
      return url.origin === location.origin && url.pathname.startsWith('/assets/') && url.pathname.endsWith('.js');
    });
    for (const url of assets) {
      const exports = await import(url);
      for (const [key, value] of Object.entries(exports)) {
        if (
          typeof value === 'function' &&
          ['success', 'error', 'loading', 'dismiss', 'remove'].every((method) => typeof value[method] === 'function')
        ) {
          return { url, key };
        }
      }
    }
    throw new Error('Actual loaded notification API was not available');
  });
}

async function paintedMode(page, mode) {
  await page.waitForFunction((mode) => {
    const roots = [...document.querySelectorAll('.orbis-theme[data-desktop-mode]')];
    return (
      roots.length >= 2 &&
      roots.every((root) => root.dataset.desktopMode === mode && root.dataset.desktopPreset === 'ocean') &&
      document.body.dataset.bsTheme === mode
    );
  }, mode);
  return page.evaluate(() => {
    const root = document.querySelector('.desktop');
    const rootStyle = getComputedStyle(root);
    const bodyStyle = getComputedStyle(document.body);
    const portal = document.querySelector('.orbis-notifications');
    const notice = portal?.querySelector('.orbis-notification');
    const rootTokens = (style) =>
      Object.fromEntries(
        ['--desktop-ink', '--desktop-muted', '--desktop-surface', '--desktop-chrome', '--desktop-status-background'].map((token) => [
          token,
          style.getPropertyValue(token).trim(),
        ]),
      );
    const frame = document.querySelector('.desktop-route-window');
    const content = frame?.querySelector('.desktop-window-content');
    return {
      roots: [...document.querySelectorAll('.orbis-theme[data-desktop-mode]')].map((element) => ({
        className: element.className,
        mode: element.dataset.desktopMode,
        preset: element.dataset.desktopPreset,
      })),
      body: { mode: document.body.dataset.bsTheme, tokens: rootTokens(bodyStyle) },
      root: { tokens: rootTokens(rootStyle) },
      portal: portal
        ? { mode: portal.dataset.desktopMode, preset: portal.dataset.desktopPreset, tokens: rootTokens(getComputedStyle(portal)) }
        : null,
      notice: notice ? { background: getComputedStyle(notice).backgroundColor, ink: getComputedStyle(notice).color } : null,
      header: {
        target: document.querySelector('.desktop-mode-toggle')?.getAttribute('aria-label'),
        pressed: document.querySelector('.desktop-mode-toggle')?.getAttribute('aria-pressed'),
      },
      scroll: { x: scrollX, y: scrollY, frame: frame?.scrollTop || 0, content: content?.scrollTop || 0 },
      documentWidth: document.documentElement.scrollWidth,
      viewport: { width: innerWidth, height: innerHeight },
    };
  });
}

function checkMode(metrics, mode) {
  assert.ok(
    metrics.roots.length >= 2 && metrics.roots.every((root) => root.mode === mode && root.preset === 'ocean'),
    'Actual desktop and notification roots must resolve the OS mode and retain Ocean',
  );
  assert.equal(metrics.body.mode, mode, 'Body mode must follow the OS');
  samePrivate(metrics.body.tokens, metrics.root.tokens, 'Body theme tokens must follow the actual desktop');
  assert.ok(metrics.portal, 'Actual notification portal is required');
  samePrivate(metrics.portal.tokens, metrics.root.tokens, 'Notification portal tokens must follow the desktop');
  assert.equal(metrics.header.target, `Switch to ${mode === 'dark' ? 'light' : 'dark'} mode`, 'Header action must target the opposite resolved mode');
  assert.equal(metrics.header.pressed, String(mode === 'dark'), 'Header pressed state must resolve the OS mode');
  assert.ok(metrics.documentWidth <= metrics.viewport.width + 1, 'Actual route must fit the viewport');
}

function checkStatus(metrics, viewport) {
  assert.equal(metrics.heading, 'System status');
  assert.equal(metrics.background, metrics.expectedBackground, 'Status paint must resolve the active shared background');
  samePrivate(
    metrics.colors,
    { ink: metrics.expectedColors.ink, heading: metrics.expectedColors.ink, muted: metrics.expectedColors.muted, edge: metrics.expectedColors.edge },
    'Status text and edge must resolve the active tokens',
  );
  samePrivate(metrics.wordIssues, [], 'Ordinary status words must remain complete');
  samePrivate(metrics.paintIssues, [], 'Status text must remain inside the card');
  samePrivate(metrics.nodeOverflow, [], 'Status values must not crowd or overflow their own layout');
  assert.ok(metrics.gradientColors.length >= 2 && metrics.wordCount > 0, 'Real painted status gradient and text are required');
  assert.ok(
    metrics.card.left >= 0 && metrics.card.right <= viewport.width + 1 && metrics.documentWidth <= viewport.width + 1,
    'Actual status card must fit horizontally',
  );
}

async function chromeMetrics(page) {
  return page.evaluate(() => {
    const chrome = (element) => {
      if (!element) return null;
      const style = getComputedStyle(element);
      return {
        background: style.backgroundColor,
        blur: style.backdropFilter,
        shadow: style.boxShadow,
        borders: [style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor],
        transition: style.viewTransitionName,
      };
    };
    const frame = document.querySelector('.desktop-route-window');
    return {
      bar: chrome(document.querySelector('.desktop-system-bar')),
      dock: chrome(document.querySelector('.desktop-dock')),
      frame: chrome(frame),
      header: chrome(frame?.querySelector('.desktop-window-bar')),
      navigation: frame?.dataset.windowNavigation,
    };
  });
}

function checkChrome(metrics) {
  for (const chrome of [metrics.bar, metrics.dock]) {
    assert.ok(chrome && chrome.blur === 'blur(28px) saturate(1.45)', 'Topbar and dock must retain matching28px glass blur');
    assert.ok(chrome.background.startsWith('rgba(') && !chrome.background.endsWith(', 1)'), 'Chrome must be translucent');
    assert.ok(
      chrome.borders.every((color) => color === 'rgba(0, 0, 0, 0)') && !chrome.shadow.includes('inset'),
      'Chrome must not add a bright frame rim or inset sheen',
    );
  }
  if (metrics.navigation === 'desktop') {
    assert.equal(metrics.frame.background, 'rgba(0, 0, 0, 0)', 'Desktop frame must not put a pale surface under glass');
    assert.equal(metrics.frame.blur, 'none');
    assert.equal(metrics.frame.transition, 'none');
    assert.ok(
      metrics.frame.borders.every((color) => color === 'rgba(0, 0, 0, 0)') && !metrics.frame.shadow.includes('inset'),
      'Desktop frame must have no bright rim',
    );
    assert.equal(metrics.header.blur, metrics.dock.blur);
    assert.ok(metrics.header.background.startsWith('rgba(') && !metrics.header.background.endsWith(', 1)'), 'Titlebar must remain translucent');
  }
}

async function assertImages(page) {
  await page.waitForFunction(() =>
    [...document.images].every((image) => {
      const rect = image.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
      return !visible || (image.complete && image.naturalWidth > 0);
    }),
  );
  return page.evaluate(() =>
    [...document.images].map((image) => {
      const rect = image.getBoundingClientRect();
      return {
        visible: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight,
        requested: Boolean(image.currentSrc),
        complete: image.complete,
        loaded: image.naturalWidth > 0,
        lazy: image.loading === 'lazy',
      };
    }),
  );
}

async function main() {
  process.umask(0o077);
  const expectedCommit = process.env.ORBIS_AUDIT_EXPECTED_COMMIT;
  const expectedDigest = process.env.ORBIS_AUDIT_EXPECTED_DIGEST;
  const output = process.env.ORBIS_AUDIT_OUTPUT_DIR || '/tmp/orbis-live-beta41-system-mode';
  let stage = 'preflight';
  let outputReady = false;
  let browser;
  let reader;
  let activeContext;
  let origin;
  let release;
  let before;
  let contextsClosed = 0;
  const baseline = {};
  const report = {
    passed: false,
    release: null,
    source: {
      live: [
        'Actual published HTML/JS/CSS/images and API GET/HEAD responses',
        'Actual server-seeded system/Ocean preferences, app/store records and telemetry',
      ],
      controlled: [
        'Browser OS colour-scheme emulation',
        'One320px doubled-computed-text Appearance group',
        'One fresh390px browser boot with injected localStorage and document.cookie denial; HTTP authentication cookies unchanged',
        'Actual loaded toast API with a clearly labelled UI-only QA message, removed afterwards',
        'Browser-only document connect-src self policy; actual response bodies unchanged',
      ],
      omitted: [
        'Signed-out/login/guest/fallback mode transitions, manual mode edits and export/import; source coverage remains separate',
        'No48-preset matrix, all16-source layout matrix, account changes or real preference writes',
      ],
      APIBodySubstitutions: 0,
      preferenceShadows: 0,
      realWrites: 0,
      capture: 'Native viewport at actual reading/focus positions; no scroll reset',
    },
    groups: [],
    assets: {},
    forwardedReads: {},
    blockedMutations: [],
    externalRequestsBlocked: 0,
    blockedRedirects: [],
    readFailures: [],
    assetFailures: [],
    pageErrors: [],
    coreChecks: [],
    recordsUnchanged: false,
    contextsClosed: 0,
    browserClosed: false,
    cleanupFailures: [],
  };
  const screenshotDir = path.join(output, 'screenshots');
  const reportFile = path.join(output, 'report.json');
  const baselineFile = path.join(output, 'private-baseline.json');
  const save = () => privateWrite(reportFile, { ...report, stage });
  const read = async (endpoint) => {
    assert.ok(endpoint.startsWith('/api/') && !endpoint.includes('?') && !endpoint.includes('#'), 'Direct reads must use fixed owned API paths');
    const response = await reader.request.get(`${origin.origin}${endpoint}`, { maxRedirects: 0, timeout: 15000 });
    assert.ok(response.ok(), 'Owned authenticated GET failed');
    return response.json();
  };
  const verifyBuild = (build) =>
    assert.ok(
      build.version === expectedTag && build.commit === expectedCommit && build.imageDigest === expectedDigest,
      'Published build differs from independent exact pins',
    );
  const snapshot = async () => {
    const installed = await read('/api/apps/installed');
    assert.ok(Array.isArray(installed.installed), 'Actual installed app records are required');
    const apps = {};
    for (const item of installed.installed) {
      const urn = item.info?.urn;
      assert.ok(typeof urn === 'string' && urn.includes(':') && !Object.hasOwn(apps, urn), 'Installed identity must be valid and unique');
      apps[urn] = await read(`/api/apps/${encodeURIComponent(urn)}`);
      assert.equal(apps[urn].info?.urn, urn, 'Actual full app identity differs');
    }
    return { preferences: await read('/api/desktop-preferences'), installed, apps, stores: await read('/api/marketplace/all') };
  };
  const unchangedPreferences = async () =>
    samePrivate(await read('/api/desktop-preferences'), before.preferences, 'Actual raw system/Ocean preferences changed during media emulation');
  try {
    assert.equal(process.env.ORBIS_ALLOW_LIVE_SYSTEM_MODE_AUDIT, '1', 'Explicit published read-only audit opt-in is required');
    assert.equal(expectedTag, 'v0.1.0-beta.41', 'Only the reviewed beta41 target is permitted');
    assert.match(expectedCommit || '', /^87c670af[a-f0-9]{32}$/, 'The reviewed full40-character commit pin is required');
    assert.match(expectedDigest || '', /^sha256:[a-f0-9]{64}$/, 'Exact published digest is required');
    assert.equal(process.env.ORBIS_AUDIT_COOKIE_FILE, ownedCookieFile, 'Only the private owned cookie jar is permitted');
    const releaseFile = process.env.ORBIS_AUDIT_RELEASE_FILE;
    assert.ok(releaseFile, 'Explicit release manifest is required');
    origin = new URL(process.env.ORBIS_AUDIT_URL || 'http://127.0.0.1:18080');
    assert.ok(
      origin.protocol === 'http:' &&
        origin.hostname === '127.0.0.1' &&
        origin.port === '18080' &&
        origin.pathname === '/' &&
        !origin.username &&
        !origin.password &&
        !origin.search &&
        !origin.hash,
      'Only owned HTTP127.0.0.1:18080 is permitted',
    );
    const stat = fs.lstatSync(installRoot);
    assert.ok(
      stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && fs.realpathSync(installRoot) === installRoot,
      'Owned installation root mismatch',
    );
    release = parsePrivate(readOwnedInput(releaseFile), 'Release manifest');
    assert.ok(
      release.tag === expectedTag && release.commit === expectedCommit && release.image === `ghcr.io/twentylines/orbis@${expectedDigest}`,
      'Release manifest differs from explicit pins',
    );
    const cookies = parseCookies(readOwnedInput(ownedCookieFile), origin.hostname);
    temporaryOutput(output);
    assert.ok(!fs.existsSync(output), 'Use a new private evidence directory');
    privateDirectory(output);
    privateDirectory(screenshotDir);
    outputReady = true;
    report.release = { tag: expectedTag, commit: expectedCommit, digest: expectedDigest };
    report.coreChecks.push(verifyCore(release.image));
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.ORBIS_BROWSER_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    reader = await browser.newContext({ serviceWorkers: 'block' });
    await reader.addCookies(cookies);
    verifyBuild(await read('/api/system/build'));
    assert.equal((await read('/api/user-context')).isLoggedIn, true, 'Owned session must authenticate');
    const appContext = await read('/api/app-context');
    assert.ok(appContext.user?.hasSeenWelcome && appContext.user?.locale === 'en', 'Owned English account onboarding must be complete');
    before = await snapshot();
    assert.equal(before.preferences.mode, 'system', 'Root must seed actual raw system mode before this audit');
    assert.equal(before.preferences.preset, 'ocean', 'Root must seed actual Ocean preset before this audit');
    assert.ok(!before.preferences.workspace.hidden.includes('activity'), 'Home status must already be enabled; this audit will not change selection');
    baseline.before = before;
    baseline.telemetry = await read('/api/system/telemetry');
    assert.ok(
      baseline.telemetry.memory?.totalBytes > 0 && Number.isFinite(baseline.telemetry.cpu?.uptimeSeconds),
      'Actual host telemetry must be ready',
    );
    privateWrite(baselineFile, baseline);
    for (const group of [
      { width: 1440, height: 1120, textScale: 1, routes: ['home', 'monitor', 'appearance'] },
      { width: 390, height: 844, textScale: 1, routes: ['home', 'monitor', 'appearance'] },
      { width: 320, height: 800, textScale: 2, routes: ['appearance'] },
      { width: 390, height: 844, textScale: 1, denyBrowserStorage: true, routes: ['appearance'] },
    ]) {
      const viewport = { width: group.width, height: group.height };
      verifyBuild(await read('/api/system/build'));
      activeContext = await browser.newContext({ viewport, colorScheme: group.denyBrowserStorage ? 'dark' : 'light', serviceWorkers: 'block' });
      let closing = false;
      let page;
      let toastBinding;
      const jobs = [];
      const assetCounts = { document: 0, script: 0, stylesheet: 0, image: 0, font: 0 };
      const readiness = {};
      const prefix = `${group.width}x${group.height}-text${group.textScale}${group.denyBrowserStorage ? '-storage-denied' : ''}`;
      try {
        await activeContext.addCookies(cookies);
        if (group.denyBrowserStorage)
          await activeContext.addInitScript((origin) => {
            if (location.origin !== origin) return;
            const local = localStorage;
            const originalGet = Storage.prototype.getItem;
            const originalSet = Storage.prototype.setItem;
            const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
            Storage.prototype.getItem = function (...args) {
              if (this === local) throw new DOMException('Controlled browser cache denial', 'SecurityError');
              return originalGet.apply(this, args);
            };
            Storage.prototype.setItem = function (...args) {
              if (this === local) throw new DOMException('Controlled browser cache denial', 'SecurityError');
              return originalSet.apply(this, args);
            };
            if (cookie?.configurable)
              Object.defineProperty(Document.prototype, 'cookie', {
                configurable: true,
                get() {
                  throw new DOMException('Controlled JS cookie denial', 'SecurityError');
                },
                set() {
                  throw new DOMException('Controlled JS cookie denial', 'SecurityError');
                },
              });
            window.__orbisLiveStorageDenial = {
              cookieDenied: Boolean(cookie?.configurable),
              restore() {
                Storage.prototype.getItem = originalGet;
                Storage.prototype.setItem = originalSet;
                if (cookie) Object.defineProperty(Document.prototype, 'cookie', cookie);
                delete window.__orbisLiveStorageDenial;
              },
            };
          }, origin.origin);
        activeContext.on('requestfailed', (request) => {
          const target = new URL(request.url());
          if (!closing && target.origin === origin.origin && ['document', 'script', 'stylesheet', 'image', 'font'].includes(request.resourceType()))
            report.assetFailures.push({
              group: prefix,
              path: target.pathname,
              resource: request.resourceType(),
              messageHash: hash(request.failure()?.errorText || 'Asset request failed'),
            });
        });
        activeContext.on('response', (response) => {
          const request = response.request();
          const target = new URL(request.url());
          if (target.origin !== origin.origin) return;
          if (!response.ok()) {
            if (response.status() !== 304) report.readFailures.push({ group: prefix, path: target.pathname, status: response.status() });
            return;
          }
          if (target.pathname.startsWith('/api/')) readiness[target.pathname] = (readiness[target.pathname] || 0) + 1;
          const kind = request.resourceType();
          if (!Object.hasOwn(assetCounts, kind)) return;
          jobs.push(
            response
              .body()
              .then((body) => {
                assetCounts[kind]++;
                const record = { resource: kind, bytes: body.length, sha256: hash(body) };
                report.assets[`${target.pathname}:${record.sha256}`] = record;
              })
              .catch(() => {
                if (!closing) report.assetFailures.push({ group: prefix, path: target.pathname, resource: kind });
              }),
          );
        });
        await activeContext.route('**/*', async (route) => {
          const request = route.request();
          const target = new URL(request.url());
          if (target.origin !== origin.origin) {
            report.externalRequestsBlocked++;
            return route.abort('blockedbyclient');
          }
          if (!readMethods.has(request.method())) {
            report.blockedMutations.push({ group: prefix, method: request.method(), path: target.pathname });
            return route.abort('blockedbyclient');
          }
          if (
            /^\/api\/auth\//.test(target.pathname) ||
            /\/(?:refresh|restart|reboot|shutdown|install|uninstall|logout)(?:\/|$)/.test(target.pathname)
          ) {
            report.blockedMutations.push({ group: prefix, method: request.method(), path: target.pathname, reason: 'side-effect-endpoint' });
            return route.abort('blockedbyclient');
          }
          if (target.pathname.startsWith('/api/')) report.forwardedReads[target.pathname] = (report.forwardedReads[target.pathname] || 0) + 1;
          if (target.pathname === '/api/sse/app' && !target.search) return route.continue();
          try {
            const response = await route.fetch({ maxRedirects: 0, timeout: 15000 });
            if (response.status() >= 300 && response.status() < 400 && response.status() !== 304) {
              report.blockedRedirects.push({ group: prefix, path: target.pathname, status: response.status() });
              return route.abort('blockedbyclient');
            }
            const headers = response.headers();
            if (request.resourceType() === 'document')
              headers['content-security-policy'] = headers['content-security-policy']
                ? `${headers['content-security-policy']}, connect-src 'self'`
                : "connect-src 'self'";
            return route.fulfill({ response, headers });
          } catch (error) {
            if (!closing) report.readFailures.push({ group: prefix, path: target.pathname, messageHash: hash(String(error.message)) });
            return route.abort('failed').catch(() => undefined);
          }
        });
        page = await activeContext.newPage();
        page.on('pageerror', (error) =>
          report.pageErrors.push({
            group: prefix,
            type: /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'Error',
            messageHash: hash(error.message),
          }),
        );
        const capture = async (surface, mode) => {
          const file = path.join(screenshotDir, `${prefix}-${surface}-${mode}-actual-viewport.png`);
          temporaryOutput(file);
          await page.screenshot({ path: file, fullPage: false });
          fs.chmodSync(file, 0o600);
          return { file, kind: 'Actual viewport, preserved native route/focus reading position' };
        };
        for (const surface of group.routes) {
          stage = `${prefix}-${surface}`;
          const route = { home: '/dashboard', monitor: '/monitor', appearance: '/settings?tab=appearance' }[surface];
          const selector = { home: '.workspace-activity', monitor: '.desktop-host-overview', appearance: '.desktop-settings' }[surface];
          await page.emulateMedia({ colorScheme: group.denyBrowserStorage ? 'dark' : 'light' });
          await page.goto(`${origin.origin}${route}`, { waitUntil: 'domcontentloaded' });
          await page.locator(selector).waitFor();
          await page.locator('.desktop-connection-dot.is-connected').waitFor();
          if (surface === 'appearance') await page.locator('.appearance-mode-system[aria-pressed="true"]').waitFor();
          if (surface === 'home')
            await page
              .locator('.workspace-activity .workspace-section-heading p')
              .filter({ hasText: /^Uptime / })
              .waitFor();
          await settleNative(page, selector);
          if (group.textScale === 2) await scaleText(page, 2);
          const result = {
            surface,
            viewport,
            textScale: group.textScale,
            browserStorageDenied: Boolean(group.denyBrowserStorage),
            modeSequence: group.denyBrowserStorage ? ['dark', 'light', 'dark'] : ['light', 'dark', 'light'],
            states: [],
          };
          if (group.denyBrowserStorage)
            result.denial = await page.evaluate(() => ({
              enabled: Boolean(window.__orbisLiveStorageDenial),
              cookieDenied: window.__orbisLiveStorageDenial?.cookieDenied,
              rendered: Boolean(document.querySelector('.appearance-mode-system[aria-pressed="true"]')),
              fallback: Boolean(document.querySelector('.desktop-fallback')),
            }));
          if (group.denyBrowserStorage)
            assert.ok(
              result.denial.enabled && result.denial.cookieDenied && result.denial.rendered && !result.denial.fallback,
              'Denied JS storage/cookies must retain actual authenticated settings',
            );
          if (surface === 'appearance') {
            toastBinding = await loadedToast(page);
            await page.evaluate(
              async (binding) =>
                (await import(binding.url))[binding.key].success('Browser-only QA: system colour mode', {
                  id: 'live-system-mode-qa',
                  duration: Number.POSITIVE_INFINITY,
                }),
              toastBinding,
            );
            await page.locator('[data-notification-id="live-system-mode-qa"]').waitFor();
          }
          for (const [index, mode] of result.modeSequence.entries()) {
            stage = `${prefix}-${surface}-${mode}-${index}`;
            const readingBefore = await page.evaluate(() => ({
              x: scrollX,
              y: scrollY,
              frame: document.querySelector('.desktop-route-window')?.scrollTop || 0,
              content: document.querySelector('.desktop-window-content')?.scrollTop || 0,
            }));
            await page.emulateMedia({ colorScheme: mode });
            await paintedMode(page, mode);
            await settleNative(page, selector);
            const paint = await paintedMode(page, mode);
            checkMode(paint, mode);
            samePrivate(paint.scroll, readingBefore, 'An OS mode change must not move the actual reading position');
            const chrome = await chromeMetrics(page);
            checkChrome(chrome);
            const state = { mode, paint, chrome, images: await assertImages(page) };
            report.pending = { surface, viewport, textScale: group.textScale, state };
            if (surface === 'appearance') {
              state.appearance = await appearanceGeometry(page);
              checkAppearance(state.appearance);
              state.focus = [];
              await page.locator('.appearance-mode-light').focus();
              for (const modeClass of ['light', 'dark', 'system']) {
                if (modeClass !== 'light') await page.keyboard.press('Tab');
                await page.waitForTimeout(240);
                const focus = await page.locator(`.appearance-mode-${modeClass}`).evaluate((element) => {
                  const rect = element.getBoundingClientRect();
                  const style = getComputedStyle(element);
                  const barBottom = document.querySelector('.desktop-system-bar').getBoundingClientRect().bottom;
                  const frame = element.closest('.desktop-route-window');
                  const titleBottom =
                    frame.dataset.windowNavigation === 'desktop' ? frame.querySelector('.desktop-window-bar').getBoundingClientRect().bottom : 0;
                  return {
                    active: document.activeElement === element,
                    top: rect.top,
                    bottom: rect.bottom,
                    topChrome: Math.max(barBottom, titleBottom),
                    dockTop: document.querySelector('.desktop-dock').getBoundingClientRect().top,
                    outline: style.outline,
                    shadow: style.boxShadow,
                  };
                });
                assert.ok(
                  focus.active && focus.top >= focus.topChrome + 3 && focus.bottom <= focus.dockTop - 3,
                  'Native mode-card focus must clear the actual sticky chrome',
                );
                assert.ok(!focus.outline.startsWith('0px') || focus.shadow !== 'none', 'The full mode-card focus marker must remain readable');
                state.focus.push({ modeClass, ...focus });
              }
            } else {
              state.status = await inspectSurface(page, surface);
              checkStatus(state.status, viewport);
            }
            if (index < 2) state.capture = await capture(surface, mode);
            result.states.push(state);
            await unchangedPreferences();
            assert.equal(report.blockedMutations.length, 0, 'OS changes or native focus must not attempt a preference/API mutation');
          }
          const light = result.states.find((state) => state.mode === 'light');
          const dark = result.states.find((state) => state.mode === 'dark');
          assert.notDeepEqual(light.paint.root.tokens, dark.paint.root.tokens, 'Resolved desktop paint must visibly change');
          if (surface === 'appearance') {
            assert.ok(light.paint.notice && dark.paint.notice, 'Actual visible notification must be included');
            assert.notDeepEqual(light.paint.notice, dark.paint.notice, 'Actual notification paint must change with the OS');
            await page.evaluate(async (binding) => (await import(binding.url))[binding.key].remove('live-system-mode-qa'), toastBinding);
            toastBinding = undefined;
          } else {
            assert.notEqual(light.status.background, dark.status.background, 'Actual status gradient must change');
            assert.notEqual(light.status.colors.ink, dark.status.colors.ink, 'Actual status ink must change');
            assert.ok(dark.status.backgroundLuminance < light.status.backgroundLuminance - 0.02, 'Dark status must visibly darken');
          }
          result.passed = true;
          report.groups.push(result);
          delete report.pending;
          await restoreText(page);
          save();
        }
        await Promise.all(jobs);
        assert.ok(
          assetCounts.document >= group.routes.length && assetCounts.script > 0 && assetCounts.stylesheet > 0 && assetCounts.image > 0,
          'Every viewport group must actually load published HTML/scripts/styles/images',
        );
        assert.ok(readiness['/api/desktop-preferences'] >= group.routes.length, 'Every actual route must consume real server preferences');
        report.groups.at(-1).assets = assetCounts;
        report.groups.at(-1).actualReadiness = readiness;
      } catch (error) {
        if (page)
          await page
            .screenshot({ path: path.join(screenshotDir, `${prefix}-failure.png`), fullPage: false })
            .then(() => fs.chmodSync(path.join(screenshotDir, `${prefix}-failure.png`), 0o600))
            .catch(() => undefined);
        throw error;
      } finally {
        closing = true;
        if (page && !page.isClosed()) {
          if (toastBinding)
            await page
              .evaluate(async (binding) => (await import(binding.url))[binding.key].remove('live-system-mode-qa'), toastBinding)
              .catch(() => report.cleanupFailures.push('ui-notice-removal-failed'));
          await restoreText(page).catch(() => report.cleanupFailures.push('text-style-restore-failed'));
          await page
            .evaluate(() => window.__orbisLiveStorageDenial?.restore())
            .catch(() => report.cleanupFailures.push('storage-hooks-restore-failed'));
          await page.emulateMedia({ colorScheme: null }).catch(() => report.cleanupFailures.push('os-emulation-reset-failed'));
          await page.setViewportSize(viewport).catch(() => report.cleanupFailures.push('viewport-restore-failed'));
        }
        await activeContext.close();
        activeContext = undefined;
        report.contextsClosed = ++contextsClosed;
      }
    }
    stage = 'final-records';
    baseline.after = await snapshot();
    samePrivate(baseline.after, before, 'Actual preferences/app/store records changed');
    report.recordsUnchanged = true;
    verifyBuild(await read('/api/system/build'));
    report.coreChecks.push(verifyCore(release.image));
    assert.equal(report.groups.length, 8, 'Eight bounded actual route/viewport/text/storage groups are required');
    report.passed = true;
  } catch (error) {
    report.failure = { stage, type: /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'Error', messageHash: hash(String(error.message)) };
  } finally {
    if (reader && before) {
      try {
        baseline.after = await snapshot();
        samePrivate(baseline.after, before, 'Final actual records changed');
        report.recordsUnchanged = true;
      } catch {
        report.recordsUnchanged = false;
        report.cleanupFailures.push('actual-record-comparison-failed');
      }
    }
    await activeContext?.close().catch(() => report.cleanupFailures.push('active-context-close-failed'));
    await reader?.close().catch(() => report.cleanupFailures.push('reader-close-failed'));
    if (browser)
      await browser
        .close()
        .then(() => {
          report.browserClosed = true;
        })
        .catch(() => report.cleanupFailures.push('browser-close-failed'));
    if (
      !report.recordsUnchanged ||
      !report.browserClosed ||
      report.cleanupFailures.length ||
      report.pageErrors.length ||
      report.blockedMutations.length ||
      report.blockedRedirects.length ||
      report.readFailures.length ||
      report.assetFailures.length
    )
      report.passed = false;
    if (outputReady) {
      privateWrite(baselineFile, baseline);
      save();
    }
  }
  process.stdout.write(
    `${JSON.stringify({ passed: report.passed, groups: report.groups.length, resolvedStates: report.groups.reduce((sum, group) => sum + group.states.length, 0), recordsUnchanged: report.recordsUnchanged, realWrites: 0, browserClosed: report.browserClosed, reportFile: outputReady ? reportFile : null, failure: report.failure })}\n`,
  );
  if (!report.passed) process.exitCode = 1;
}

if (require.main === module)
  main().catch(() => {
    process.stderr.write('Read-only published system-mode audit failed; private inputs and call details were omitted.\n');
    process.exitCode = 1;
  });
module.exports = { main };
