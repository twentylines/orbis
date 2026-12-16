import { expect, test } from '@playwright/test';

// Exercise Chromium's native compositor on Linux, including actual edge motion.
test.use({
  launchOptions: async ({ launchOptions, browserName }, use) => {
    if (browserName !== 'chromium' || process.platform !== 'linux') return use(launchOptions);
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), '--enable-features=ElasticOverscroll,OverscrollEffectOnNonRootScrollers'] });
  },
});

test.beforeEach(async ({ page }) => {
  const user = {
    isConfigured: true,
    isLoggedIn: true,
    user: { id: 1, username: 'Operator', operator: true, hasSeenWelcome: true, locale: 'en' },
    version: { current: 'v0.9.14', latest: 'v0.9.14', releases: [] },
    apps: [],
    stores: [],
    settings: { domain: 'orbis.test' },
    userSettings: { domain: 'orbis.test', maxBackups: 5 },
    config: { domain: 'orbis.test' },
  };
  const replies: Record<string, unknown> = {
    '/api/user-context': user,
    '/api/app-context': user,
    '/api/apps/installed': { installed: [] },
    '/api/links': { links: [] },
    '/api/docker-apps': { apps: [] },
    '/api/system/operation-status': { state: 'idle' },
    '/api/health': { status: 'ok', details: { queue: { status: 'up' } } },
    '/api/desktop-preferences': { serverName: 'Server', preset: 'frost', density: 'comfortable' },
    '/api/desktop-preferences/onboarding': { complete: true },
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/sse/app') return route.fulfill({ status: 204 });
    return path in replies ? route.fulfill({ json: replies[path] }) : route.fulfill({ status: 404, json: {} });
  });
});

test('the first Apps visit after reload moves the title and body together', async ({ page }) => {
  await page.goto('/dashboard');
  const apps = page.locator('.desktop-dock-item[href="/apps"]');
  await expect(apps).toBeVisible();
  await page.reload();
  await expect(apps).toBeVisible();
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, timing) {
      const effect = animate.call(this, frames, timing);
      if (this.matches('.desktop-page-heading, .desktop-window-content')) effect.playbackRate = 0.3;
      return effect;
    };
  });
  await apps.click();
  const pane = page.locator('[data-route-section="apps"]');
  await expect(pane.locator('.docker-apps-section')).toBeVisible();
  if (!(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches))) {
    await expect
      .poll(() =>
        pane.evaluate((node) => {
          const style = (selector: string) => {
            const part = node.querySelector(selector);
            if (!part) throw new Error(selector);
            return getComputedStyle(part);
          };
          const header = style('.desktop-page-heading');
          const body = style('.desktop-window-content');
          return body.opacity === '1' && header.opacity === '1' && body.transform !== 'none' && body.transform === header.transform;
        }),
      )
      .toBe(true);
  }
  await expect(pane.locator('.desktop-window-content')).toHaveCSS('opacity', '1');
});

test('reset actions stay inside the painted panel during forward and back slides', async ({ page }) => {
  await page.goto('/settings?tab=about');
  await page.locator('[data-setting-review="reset-orbis"]').click();
  const panel = page.locator('.system-reset-dialog');
  await expect(panel).toBeVisible();
  await expect(panel).not.toHaveAttribute('data-confirmation-travel', '');
  const action = (name: string) => panel.getByRole('button', { name, exact: true });
  await action('Next').click();
  await panel.getByText('Remove accounts', { exact: true }).click();
  await expect(panel.locator('[data-slide-step]')).toHaveCount(1);
  await expect(action('Next')).toBeEnabled();
  const gap = await panel.evaluateHandle((node) => {
    const footer = node.querySelector('.system-reset-actions');
    if (!footer) throw new Error('Missing reset actions');
    let min = Number.POSITIVE_INFINITY;
    const sample = () => {
      const paint = node.querySelector('.orbis-confirmation-paint')?.getBoundingClientRect();
      const surface = paint?.height ? paint : node.getBoundingClientRect();
      min = Math.min(min, surface.bottom - footer.getBoundingClientRect().bottom);
      if (node.isConnected) requestAnimationFrame(sample);
    };
    sample();
    return () => min;
  });
  for (const [name, step] of [
    ['Next', 2],
    ['Back', 1],
  ] as const) {
    await action(name).click();
    await expect(panel.locator(`[data-slide-step="${step}"]`)).toBeVisible();
    await expect(panel.locator('[data-slide-step]')).toHaveCount(1);
  }
  expect(await gap.evaluate((read) => read())).toBeGreaterThanOrEqual(-1);
});

test('Apps lets the browser handle overscroll inside a stationary card', async ({ page }) => {
  await page.goto('/apps');
  await expect(page.locator('.docker-apps-section')).toBeVisible();
  const result = await page.locator('.desktop-route-page').evaluate(async (card) => {
    const pane =
      card.querySelector<HTMLElement>('.store-split-desktop .store-catalogue-pane') ?? card.querySelector<HTMLElement>('.desktop-window-content');
    const heading = card.querySelector('header');
    const surface = card.querySelector('.desktop-route-surface');
    const content = pane?.firstElementChild;
    if (!pane || !(content instanceof HTMLElement) || !heading || !surface) throw new Error('Missing Apps pane');
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    content.style.minHeight = '200vh';
    const extent = pane.scrollHeight - pane.clientHeight;
    const position = () => [card, surface, heading].map((node) => node.getBoundingClientRect().top);
    const fixed = position();
    for (const edge of [0, extent / 2, extent]) {
      pane.scrollTop = edge;
      await frame();
      const resting = content.getBoundingClientRect().top;
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: edge ? 120 : -120 });
      content.dispatchEvent(event);
      await frame();
      if (event.defaultPrevented || content.getBoundingClientRect().top !== resting) throw new Error('Wheel event was intercepted');
      if (position().some((top, i) => top !== fixed[i]) || Math.abs(pane.scrollTop - edge) > 1) throw new Error('Card moved or pane did not scroll');
    }
    const style = getComputedStyle(pane);
    return { extent, overscroll: style.overscrollBehaviorY, overflow: style.overflowY, willChange: style.willChange };
  });
  expect(result.extent).toBeGreaterThan(0);
  expect(result.overscroll).toBe('contain');
  expect(result.overflow).toBe('auto');
  expect(result.willChange).toContain('scroll-position');
});

test('Apps bounces only when its contents overflow', async ({ page, browserName, isMobile }) => {
  test.skip(browserName !== 'chromium' || isMobile, 'Desktop Chromium wheel input');
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.goto('/dashboard');
  await page.locator('.desktop-dock-item[href="/apps"]').click();
  await expect(page.locator('.docker-apps-section')).toBeVisible();
  await expect(page.locator('[data-route-section="apps"]')).not.toHaveAttribute('data-section-phase', 'card');
  const pane = page.locator('.store-catalogue-pane:visible, .desktop-window-content:not(:has(.store-split-desktop))').first();
  await pane.evaluate((node) => {
    const stripe = document.createElement('div');
    stripe.style.cssText = 'height:120px;flex:none;background:linear-gradient(black 50%,white 50%)';
    const spacer = document.createElement('div');
    spacer.style.flex = 'none';
    node.replaceChildren(stripe, spacer);
  });
  await expect(pane).toHaveAttribute('data-pane-fits', '');
  const box = await pane.boundingBox();
  if (!box) throw new Error('Missing Apps pane');
  const x = Math.round(box.x + box.width / 2);
  const capture = () => page.screenshot({ clip: { x, y: Math.round(box.y + 100), width: 8, height: 140 } });
  const pull = async () => {
    await page.mouse.move(x, box.y + 140);
    for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -100);
    return capture();
  };
  const still = await capture();
  expect((await pull()).equals(still)).toBe(true);
  await pane
    .locator(':scope > div')
    .last()
    .evaluate((node) => {
      node.style.height = '200vh';
    });
  await expect(pane).toHaveCSS('overscroll-behavior-y', 'contain');
  const resting = await capture();
  expect((await pull()).equals(resting)).toBe(false);
  await expect.poll(async () => (await capture()).equals(resting)).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('setup slides Performance and Updates side by side in both directions', async ({ page }) => {
  await page.route('**/api/desktop-preferences/onboarding', (route) => route.fulfill({ json: { complete: false } }));
  await page.goto('/dashboard');
  await page.getByText('Start fresh', { exact: true }).click();
  const next = page.getByRole('button', { name: 'Continue', exact: true });
  for (const name of ['Server', 'Customisation', 'Performance']) {
    await next.click();
    await expect(page.locator('.orbis-setup-step[data-present="true"]')).toContainText(name);
    await expect(page.locator('.orbis-setup-step')).toHaveCount(1);
  }
  const sample = await page.evaluateHandle(() => {
    let frames = 0;
    let minGap = Number.POSITIVE_INFINITY;
    const measure = () => {
      const steps = Array.from(document.querySelectorAll('.orbis-setup-step')).filter((step) => {
        const style = getComputedStyle(step);
        return style.visibility !== 'hidden' && style.opacity !== '0';
      });
      if (steps.length === 2) {
        const [left, right] = steps.map((step) => step.getBoundingClientRect()).sort((a, b) => a.left - b.left);
        if (left.right > 0 && right.left < innerWidth) {
          frames++;
          minGap = Math.min(minGap, right.left - left.right);
        }
      }
      requestAnimationFrame(measure);
    };
    measure();
    return () => ({ frames, minGap });
  });
  for (const [button, name] of [
    [next, 'Updates'],
    [page.getByRole('button', { name: 'Back', exact: true }), 'Performance'],
  ] as const) {
    await button.click();
    await expect(page.locator('.orbis-setup-step[data-present="true"]')).toContainText(name);
    await expect(page.locator('.orbis-setup-step')).toHaveCount(1);
  }
  const { frames, minGap } = await sample.evaluate((read) => read());
  if (!(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches))) expect(frames).toBeGreaterThan(0);
  expect(minGap).toBeGreaterThanOrEqual(0);
});

test('a dashboard reload keeps the original loader when the status check finishes mid-animation', async ({ page }) => {
  test.skip(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'No animated scan with reduced motion');
  await page.goto('/dashboard');
  await expect(page.locator('.workspace[data-startup-ready="true"]')).toBeVisible();

  // Hold only this reload's status response until the first loader is visibly moving.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/system/operation-status*', async (route) => {
    await gate;
    await route.fulfill({ json: { state: 'idle' } });
  });
  await page.addInitScript(() => {
    const starts = { scan: 0, formation: 0 };
    Object.assign(window, { loaderStarts: starts });
    document.addEventListener('animationstart', (event) => {
      if (!(event.target instanceof Element) || !event.target.closest('.orbis-startup')) return;
      if (event.animationName === 'recovery-glint-track') starts.scan++;
      if (event.animationName === 'orbis-galaxy-gather') starts.formation++;
    });
  });
  await page.reload({ waitUntil: 'commit' });
  try {
    await page.waitForFunction(() => {
      const scan = document.querySelector('.orbis-startup-scan .recovery-progress-scan');
      return Number(scan?.getAnimations()[0]?.currentTime) > 150 && document.querySelector('.orbis-startup-mark[data-ready]');
    });
  } finally {
    release();
  }
  await expect(page.locator('.workspace[data-startup-ready="true"]')).toBeVisible();
  await expect(page.locator('.orbis-startup')).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, 'loaderStarts'))).toEqual({ scan: 1, formation: 16 });
});

test('quick dock switches paint a single destination without a blank glass frame', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.locator('.desktop-view-home .workspace-heading')).toBeVisible();
  await expect(page.locator('[data-initial-startup]')).toHaveCount(0);
  const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  let releaseInventory: (() => void) | undefined;
  const inventory = new Promise<void>((resolve) => {
    releaseInventory = resolve;
  });
  await page.route('**/api/docker-apps*', async (route) => {
    await inventory;
    await route.fulfill({ json: { apps: [] } });
  });
  // Sample at the first paint, before fast dock clicks can be hidden by a settled screenshot.
  for (const path of ['apps', 'app-store', 'dashboard', 'monitor', 'dashboard', 'updates', 'dashboard', 'settings']) {
    const sample = await page.evaluate(async (section) => {
      const dock = document.querySelector<HTMLElement>(`.desktop-dock-item[href="/${section}"]`);
      if (!dock) throw new Error(section);
      dock.click();
      const selector = section === 'dashboard' ? '.desktop-view-home' : `[data-route-section="${section}"]`;
      for (let i = 0; i < 180; i++) {
        await new Promise(requestAnimationFrame);
        const view = document.querySelector<HTMLElement>(`#desktop-content > ${selector}`);
        if (!view) continue;
        const surface = view.querySelector('.desktop-route-surface') ?? view;
        const parts = section === 'dashboard' ? [view] : Array.from(view.querySelectorAll('.desktop-page-heading, .desktop-window-content'));
        return {
          visible: [...document.querySelectorAll('#desktop-content > .desktop-view')].filter((item) => item.getClientRects().length).length,
          glass: getComputedStyle(surface).opacity,
          alpha: parts.map((node) => Number(getComputedStyle(node).opacity)),
          moving: parts.map((node) => node.getAnimations().some((motion) => motion.id === 'orbis-section-travel' && motion.playState === 'running')),
        };
      }
      throw new Error(`Missing ${selector}`);
    }, path);
    if (path === 'apps') releaseInventory?.();
    expect(sample.visible, path).toBe(1);
    expect(sample.glass, path).toBe('1');
    expect(sample.alpha.length).toBe(path === 'dashboard' ? 1 : 2);
    expect(Math.min(...sample.alpha), path).toBeGreaterThan(0);
    expect(new Set(sample.alpha).size, path).toBe(1);
    expect(sample.moving, path).toEqual(sample.alpha.map(() => !reduced));
  }
  await expect(page.locator('.desktop-page-heading')).toHaveText(/Settings/);
  await expect(page.locator('.desktop-window-content')).toHaveCSS('transform', 'none');
});

test('Store install opens with required fields, keeps actions fixed and submits once', async ({ page }) => {
  const app = {
    name: 'Notes',
    urn: 'notes:local',
    id: 'notes',
    short_desc: 'Local notes',
    available: true,
    deprecated: false,
    categories: ['utilities'],
  };
  const fields = Array.from({ length: 10 }, (_, i) => ({
    type: i === 1 ? 'password' : 'text',
    env_variable: 'FIELD_' + i,
    label: 'Field ' + i,
    required: i < 2,
  }));
  const version = {
    label: 'Windows Version',
    type: 'text',
    env_variable: 'VERSION',
    required: true,
    options: Array.from({ length: 15 }, (_, i) => ({ label: 'Version ' + i, value: String(i) })),
  };
  const disk = { type: 'text', label: 'Disk Size', env_variable: 'DISK_SIZE', required: true, placeholder: '16' };
  const other = { ...app, name: 'Calendar', id: 'calendar', urn: 'calendar:local' };
  const installs: unknown[] = [];
  let releaseDetails!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseDetails = resolve;
  });
  await page.route('**/api/**', async (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === '/api/tasks')
      return route.fulfill({ json: { tasks: [], sampledAt: new Date().toISOString(), storage: 'persistent', retentionDays: 30, limit: 300 } });
    if (path === '/api/marketplace/apps/search') return route.fulfill({ json: { data: [app, other], total: 2 } });
    if (path === '/api/marketplace/enabled') return route.fulfill({ json: { appStores: [] } });
    if (path === '/api/apps/' + app.urn) {
      await gate;
      return route.fulfill({
        json: { info: { ...app, version: '1.0', form_fields: [...fields, disk, version], dynamic_config: true, port: 8090 }, metadata: {} },
      });
    }
    if (path === '/api/app-lifecycle/' + app.urn + '/install') {
      installs.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true } });
    }
    if (path.includes('/i18n/')) return route.fulfill({ json: { APP_INSTALL_FORM_SUBMIT_INSTALL: 'Install' } });
    return route.fallback();
  });
  await page.goto('/app-store?view=apps');
  await page.getByRole('button', { name: 'Install Notes' }).click();
  const panel = page.locator('.store-install-confirm');
  await expect(panel.locator('.store-install-fields')).toHaveAttribute('data-reserved', 'true');
  await expect(panel).not.toHaveAttribute('data-confirmation-travel', '');
  const sibling = page.locator('button[aria-label="Install Calendar"]');
  await expect(sibling).toBeEnabled();
  await expect(sibling).toHaveAttribute('aria-busy', 'false');
  const pending = await panel.boundingBox();
  if (!pending) throw new Error('Expected a visible install popup');
  releaseDetails();
  const account = panel.locator('input[name=FIELD_0]');
  await expect(account).toBeInViewport();
  const ready = await panel.boundingBox();
  expect(ready?.height).toBeCloseTo(pending.height, 0);
  expect(ready?.y).toBeCloseTo(pending.y, 0);
  const confirm = panel.getByRole('button', { name: 'Install', exact: true });
  await expect(panel).not.toHaveAttribute('data-confirmation-travel', '');
  await expect(confirm).toBeInViewport();
  const position = await confirm.boundingBox();
  await panel.locator('input[name=FIELD_9]').scrollIntoViewIfNeeded();
  await expect(confirm).toBeInViewport();
  expect((await confirm.boundingBox())?.y).toBe(position?.y);
  await confirm.click();
  await expect(account).toBeFocused();
  await expect(account).toHaveAttribute('aria-invalid', 'true');
  const password = panel.locator('input[name=FIELD_1]');
  await expect(password).toHaveAttribute('aria-invalid', 'true');
  expect(installs).toHaveLength(0);
  await account.fill('local');
  await confirm.click();
  await expect(password).toBeFocused();
  await expect(account).toHaveValue('local');
  expect(installs).toHaveLength(0);
  await password.fill('fixture-only');
  await expect(panel.locator('input[name=DISK_SIZE]')).toHaveValue('16');
  await panel.locator('button[aria-haspopup=menu]').first().click();
  await page.getByRole('menuitemradio', { name: 'Version 1', exact: true }).click();
  await expect(panel).toBeVisible();
  await confirm.click();
  await expect(panel).toHaveCount(0);
  expect(installs).toEqual([expect.objectContaining({ FIELD_0: 'local', port: 8090, DISK_SIZE: '16', VERSION: '1' })]);
});

test('Template sync checks again on each request and only applies changes after confirmation', async ({ page }) => {
  const app = {
    name: 'Notes',
    urn: 'notes:local',
    id: 'notes',
    short_desc: 'Local notes',
    available: true,
    deprecated: false,
    categories: ['utilities'],
    version: '1.0',
    form_fields: [],
    port: 8090,
    dynamic_config: true,
  };
  let comparison: boolean | null = false;
  let syncs = 0;
  await page.route('**/api/**', (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === '/api/tasks')
      return route.fulfill({ json: { tasks: [], sampledAt: new Date().toISOString(), storage: 'persistent', retentionDays: 30, limit: 300 } });
    if (path === '/api/marketplace/apps/search') return route.fulfill({ json: { data: [app], total: 1 } });
    if (path === '/api/marketplace/enabled') return route.fulfill({ json: { appStores: [] } });
    if (path === '/api/apps/' + app.urn)
      return route.fulfill({ json: { info: { ...app, description: 'Local notes' }, metadata: {}, app: { ...app, status: 'stopped', config: {} } } });
    if (path === '/api/apps/' + app.urn + '/template/diff')
      return route.fulfill({ json: { hasChanges: comparison, current: 'a', template: 'b', localVersion: 1, templateVersion: 2 } });
    if (path === '/api/apps/' + app.urn + '/template/sync') {
      syncs++;
      return route.fulfill({ json: { success: true } });
    }
    if (path.includes('/i18n/')) {
      return route.fulfill({
        json: {
          APP_SYNC_WITH_TEMPLATE: 'Sync with Template',
          APP_SYNC_NO_CHANGES: 'Already in sync',
          APP_SYNC_VIEW_DIFF: 'View changes',
          APP_SYNC_CHECK_ERROR: 'Check failed',
          APP_SYNC_CONFIRM: 'Sync Now',
        },
      });
    }
    return route.fallback();
  });
  await page.goto('/app-store?view=apps');
  await page.getByText('Notes', { exact: true }).first().click();
  const check = async () => {
    await page.getByRole('button', { name: 'More application actions' }).click();
    await page.getByText('Sync with Template', { exact: true }).click();
  };
  const panel = page.locator('.app-template-confirm');
  await check();
  await expect(page.getByText('Already in sync')).toBeVisible();
  await expect(panel).toHaveCount(0);
  comparison = true;
  await check();
  await panel.getByText('View changes').click();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  comparison = null;
  await check();
  await expect(page.getByText('Check failed')).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(syncs).toBe(0);
  comparison = true;
  await check();
  await expect(panel.getByText('View changes')).toBeVisible();
  await panel.getByRole('button', { name: 'Sync Now' }).click();
  await expect(panel).toHaveCount(0);
  expect(syncs).toBe(1);
});

test('the sign-in dot stays contracted as Home appears, even with slow playback', async ({ page }) => {
  let signedIn = false;
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!signedIn && path === '/api/user-context') return route.fulfill({ json: { isConfigured: true, isLoggedIn: false } });
    if (path === '/api/auth/login') {
      signedIn = true;
      return route.fulfill({ json: { success: true } });
    }
    if (path === '/api/tasks')
      return route.fulfill({ json: { tasks: [], sampledAt: new Date().toISOString(), storage: 'persistent', retentionDays: 30, limit: 300 } });
    if (path.includes('/i18n/')) return route.fulfill({ json: {} });
    return route.fallback();
  });
  await page.goto('/login');
  await page.locator('input[name="username"]').fill('example@test.local');
  const password = page.locator('input[type=password]');
  await password.fill('fixtureOnly');
  const reduced = await page.evaluate(() => {
    document.addEventListener('animationstart', (event) => {
      if (event.animationName !== 'orbis-sign-in-dot' || !(event.target instanceof Element)) return;
      for (const animation of event.target.getAnimations()) {
        if ('animationName' in animation && animation.animationName === event.animationName) animation.playbackRate = 0.35;
      }
    });
    window.addEventListener('orbis-startup-reveal', () => {
      const dot = document.querySelector('.orbis-login-surface[data-revealing] .orbis-session-galaxy');
      if (dot) document.documentElement.dataset.dotWidthAtReveal = String(dot.getBoundingClientRect().width);
    });
    return matchMedia('(prefers-reduced-motion: reduce)').matches;
  });
  await password.press('Enter');
  await expect(page.locator('.desktop-view-home')).toBeVisible();
  await expect(page.locator('.orbis-login-surface')).toHaveCount(0, { timeout: 10000 });
  if (!reduced) {
    const width = Number(await page.locator('html').getAttribute('data-dot-width-at-reveal'));
    expect(width).toBeGreaterThan(0);
    expect(width).toBeLessThan(9);
  }
});

test('Home keeps widget glass aligned as dock travel finishes', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The two rows are simultaneously visible on desktop');
  test.skip(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'Dock travel is disabled');
  await page.setViewportSize({ width: 1340, height: 960 });
  await page.goto('/apps');
  await expect(page.locator('[data-initial-startup]')).toHaveCount(0);
  await page.addStyleTag({
    content: `
      .desktop { --orbis-wallpaper-image: linear-gradient(110deg, #120a58 20%, #ffa800 45%, #502 80%) !important; }
      .workspace-widget-content section > * { visibility: hidden; }
      .workspace-apps, .workspace-operations { min-height: 200px; }
    `,
  });
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      const animation = animate.call(this, frames, options);
      if (this.matches('.desktop-view-home')) {
        animation.pause();
        animation.currentTime = 0;
      }
      return animation;
    };
  });
  await page.locator('.desktop-dock-item[href="/dashboard"]').click();
  await expect(page.locator('.workspace-apps')).toBeVisible();
  const cards = await page.locator('.workspace-apps, .workspace-operations').evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { x: box.left + 60, y: box.top + 60, width: Math.floor(box.width - 120), height: 24 };
    }),
  );
  expect(cards).toHaveLength(2);
  const view = page.locator('.desktop-view-home');
  const snapshot = async () => Promise.all(cards.map((clip) => page.screenshot({ clip })));
  const initial = await snapshot();
  await view.evaluate((element) => {
    const travel = element.getAnimations().find((item) => item.id === 'orbis-section-travel');
    if (!travel) throw new Error('Home did not start its entrance');
    travel.finish();
  });
  const settled = await snapshot();
  for (const [index, sample] of initial.entries()) expect(settled[index]?.equals(sample)).toBe(true);
  await expect(page.locator('.workspace-widget-material').first()).toBeVisible();
});

test('external link confirmation keeps invalid entries and submits the corrected URL from the keyboard', async ({ page }) => {
  let submitted: unknown;
  await page.route('**/api/links', (route) => {
    if (route.request().method() === 'POST') {
      submitted = route.request().postDataJSON();
      return route.fulfill({ json: { id: 2 } });
    }
    return route.fulfill({ json: { links: [{ id: 1, userId: 1, title: 'Docs', description: '', iconUrl: '', url: 'https://example.org' }] } });
  });
  await page.goto('/apps');
  await page.getByRole('button', { name: 'Add external link' }).click();
  const popup = page.locator('.orbis-link-dialog[data-confirmation-morph]');
  const title = popup.locator('input[name=title]');
  const url = popup.locator('input[name=url]');
  await expect(title).toBeFocused();
  await title.fill('Calendar');
  await popup.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(url).toHaveAttribute('aria-invalid', 'true');
  await expect(title).toHaveValue('Calendar');
  await url.fill('https://example.org/calendar');
  await url.press('Enter');
  await expect(popup).toHaveCount(0);
  expect(submitted).toMatchObject({ title: 'Calendar', url: 'https://example.org/calendar' });
});

test('Updates centres visible icon strokes against tab and action labels', async ({ page }) => {
  await page.goto('/updates');
  const toolbar = page.locator('.desktop-updates-toolbar');
  await expect(toolbar).toBeVisible();
  await expect(page.locator('[data-initial-startup]')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const offsets = await toolbar.locator('button, a').evaluateAll((rows) =>
    rows.flatMap((row) => {
      const icon = row.querySelector('svg');
      const label = row.querySelector('span');
      const matrix = icon?.getScreenCTM();
      if (!icon || !label || !matrix || !label.getClientRects().length) return [];
      const box = icon.getBBox();
      const y = new DOMPoint(box.x + box.width / 2, box.y + box.height / 2).matrixTransform(matrix).y;
      return [row, label].map((node) => {
        const rect = node.getBoundingClientRect();
        return Math.abs(y - rect.top - rect.height / 2);
      });
    }),
  );
  expect(offsets.length).toBeGreaterThanOrEqual(4);
  expect(Math.max(...offsets)).toBeLessThan(0.4);
});

test('Add custom app fades through blur without sliding or stacking pages', async ({ page }) => {
  await page.goto('/apps');
  await expect(page.locator('[data-initial-startup]')).toHaveCount(0);
  const open = page.locator('.app-library-empty-actions button').first();
  const close = page.locator('.custom-app-create-close');
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      const animation = animate.call(this, frames, options);
      if (this.matches('.desktop-window-content') && Array.isArray(frames) && frames[0]?.filter) {
        const data = document.body.dataset;
        const type = frames[0].opacity === 0 ? 'in' : 'out';
        data.formTravel = (data.formTravel ?? '') + type;
        if (frames.some((frame) => frame.transform) || this.querySelectorAll('.custom-app-create-page, .app-library-empty-actions').length !== 1)
          data.formTravel += 'overlap';
        if (type === 'out')
          animation.finished.then(
            () => {
              data.formTravel += 'done';
            },
            () => {
              data.formTravel += 'cancelled';
            },
          );
      }
      return animation;
    };
  });
  await open.click();
  await expect(close).toBeVisible();
  await close.click();
  await expect(open).toBeVisible();
  const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  expect(await page.locator('body').getAttribute('data-form-travel')).toBe(reduced ? null : 'outdoneinoutdonein');
  await expect(page.locator('.desktop-window-content')).toHaveCSS('filter', 'none');
  await expect(open).toBeEnabled();
});

test('search fades on a fixed grid with the same border geometry through the last frame', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.locator('.workspace-operations')).toBeVisible();
  const shadows = await page
    .locator('.workspace-widget-content > section')
    .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).boxShadow));
  expect(shadows.every((shadow) => shadow === 'none')).toBe(true);
  await page.locator('.desktop-search-trigger').click();
  const panel = page.locator('.desktop-search-dropdown');
  await expect(panel).toBeVisible();
  const positions = await panel.evaluate(async (node) => {
    const card = node.querySelector('.desktop-search-result');
    if (!card) throw new Error('Expected a search result');
    const position = () => {
      const { x, y, width, height } = card.getBoundingClientRect();
      return JSON.stringify([x, y, width, height, getComputedStyle(card).borderRadius]);
    };
    const samples = [position()];
    const motion = node.getAnimations().find((a) => a.id === 'orbis-search-results-open');
    if (motion) {
      for (const time of [125, 220, 380, 455]) {
        motion.pause();
        motion.currentTime = time;
        await new Promise(requestAnimationFrame);
        samples.push(position());
      }
      motion.finish();
      samples.push(position());
    }
    return samples;
  });
  expect(new Set(positions).size).toBe(1);
});

test('the dashboard keeps the shutdown screen after Sentinel loses the controller', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.locator('.desktop-dock')).toBeVisible();
  await page.evaluate(() => {
    const power = new BroadcastChannel('orbis-power');
    power.postMessage('stop-orbis');
    power.close();
  });
  await expect(page.getByText('Shutting down Orbis')).toBeVisible();
  await page.route('**/api/**', (route) => route.abort());
  await expect(page.getByText('Orbis is offline')).toBeVisible({ timeout: 8000 });
  await expect(page.getByText('Reconnecting to Orbis')).toHaveCount(0);
});

test('the Orbis shortcut keeps one glass layer through the Home entrance', async ({ page }) => {
  test.skip(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'Motion disabled');
  await page.goto('/apps');
  await expect(page.locator('[data-initial-startup]')).toHaveCount(0);
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      const animation = animate.call(this, frames, options);
      if (this.matches('.workspace-widget')) animation.pause();
      return animation;
    };
  });
  await page.locator('.desktop-brand').click();
  const widget = page.locator('.workspace-widget').first();
  const material = widget.locator('.workspace-widget-material');
  await expect(widget).toBeVisible();
  const sample = () =>
    material.evaluate((node) => [
      getComputedStyle(node).display,
      getComputedStyle(node, '::before').filter,
      getComputedStyle(node, '::after').backgroundColor,
    ]);
  const initial = await sample();
  expect(initial[0]).toBe('block');
  await widget.evaluate((node) => {
    const animation = node.getAnimations().find((a) => a.id === 'orbis-home-tile');
    if (!animation?.effect) throw new Error('Missing widget entrance');
    animation.currentTime = animation.effect.getComputedTiming().endTime - 1;
  });
  expect(await sample()).toEqual(initial);
  await widget.evaluate((node) =>
    node
      .getAnimations()
      .find((a) => a.id === 'orbis-home-tile')
      ?.finish(),
  );
  expect(await sample()).toEqual(initial);
});

test('Stop download cancels only the displayed install request', async ({ page }) => {
  const app = {
    name: 'Bitcoin',
    urn: 'bitcoind:migrated',
    id: 'bitcoind',
    short_desc: 'Bitcoin',
    available: true,
    deprecated: false,
    categories: ['utilities'],
    version: '1.0',
    form_fields: [],
    port: 8333,
    dynamic_config: true,
  };
  const requestId = '1a222222-2222-4222-8222-222222222222';
  const job = {
    requestId,
    appUrn: app.urn,
    status: 'running',
    phase: 'pulling_images',
    command: 'install',
    cancellable: true,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    message: '',
  };
  const writes: string[] = [];
  await page.route('**/api/**', (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === '/api/marketplace/apps/search') return route.fulfill({ json: { data: [app], total: 1 } });
    if (path === '/api/marketplace/enabled') return route.fulfill({ json: { appStores: [] } });
    if (path === '/api/apps/' + app.urn)
      return route.fulfill({ json: { info: { ...app, description: 'Bitcoin' }, metadata: {}, app: { ...app, status: 'installing', config: {} } } });
    if (path.startsWith('/api/app-lifecycle/')) {
      if (route.request().method() !== 'GET') {
        writes.push(path);
        job.cancellable = false;
        job.status = 'cancelling';
      }
      return route.fulfill({ json: { job } });
    }
    return route.fallback();
  });
  await page.goto('/dashboard');
  await page.locator('.desktop-dock-item[href="/app-store"]').click({ timeout: 5500 });
  await page.getByText('Bitcoin', { exact: true }).first().click();
  await page.getByRole('button', { name: 'More application actions' }).click({ timeout: 7000 });
  await page.getByRole('menuitem', { name: 'Stop download' }).click({ timeout: 4000 });
  const dialog = page.getByRole('dialog', { name: 'Stop download?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Stop download' }).click();
  await expect.poll(() => writes).toEqual(['/api/app-lifecycle/' + app.urn + '/jobs/' + requestId + '/cancel']);
});

test('Task centre keeps its glass steady from insertion through the entrance', async ({ page }) => {
  await page.goto('/dashboard');
  const trigger = page.locator('.desktop-task-trigger');
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const panel = document.querySelector<HTMLElement>('.desktop-task-panel');
      if (!panel) return;
      observer.disconnect();
      const frames = new Set<string>();
      const start = performance.now();
      function sample() {
        if (!panel?.isConnected) return;
        const css = getComputedStyle(panel);
        frames.add(
          JSON.stringify({
            border: css.borderTopWidth,
            outline: css.outlineStyle,
            clip: css.clipPath,
            glass: css.backdropFilter,
            opacity: css.opacity,
            transform: css.transform,
          }),
        );
        if (performance.now() - start < 320) requestAnimationFrame(sample);
        else panel.dataset.testFrames = JSON.stringify([...frames].map((f) => JSON.parse(f)));
      }
      sample();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await trigger.click();
  const panel = page.locator('.desktop-task-panel');
  await expect(panel).toHaveAttribute('data-test-frames', /./);
  expect(JSON.parse((await panel.getAttribute('data-test-frames')) ?? '[]')).toEqual([
    { border: '0px', outline: 'none', clip: 'none', glass: expect.stringContaining('blur'), opacity: '1', transform: 'none' },
  ]);
});

test('Apps waits for Docker inventory without showing placeholder cards', async ({ page }) => {
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/docker-apps**', async (route) => {
    await delay;
    await route.fulfill({ json: { apps: [] } });
  });
  try {
    await page.goto('/dashboard');
    await page.locator('.desktop-dock-item[href="/apps"]').click();
    await expect(page.locator('.docker-inventory-pending')).toBeAttached();
    await expect(page.locator('.docker-apps-section .orbis-skeleton')).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator('.docker-apps-empty')).toBeVisible();
});
