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

test('the first Apps visit after reload keeps the title fixed while the body enters', async ({ page }) => {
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
          return body.opacity === '1' && header.opacity === '1' && body.transform !== 'none' && header.transform === 'none';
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
  await expect(panel.getByText('Erase data', { exact: true })).toBeVisible();
  await panel.getByText('Reset settings', { exact: true }).click();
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

test('only erasing managed apps adds a warning before typed confirmation', async ({ page }) => {
  await page.goto('/settings?tab=about');
  await page.locator('[data-setting-review="reset-orbis"]').click();
  const panel = page.locator('.system-reset-dialog');
  const advance = async (name: string) => {
    await panel.getByRole('button', { name, exact: true }).click();
    await expect(panel.locator('[data-slide-step]')).toHaveCount(1);
  };
  await advance('Next');
  await expect(panel.getByRole('radio', { checked: true })).toHaveCount(0);
  await panel.getByText('Erase data', { exact: true }).click();
  await advance('Next');
  await expect(panel.getByRole('heading', { name: 'Before you erase' })).toBeVisible();
  await expect(panel.getByText(/uninstall every Docker app/)).toBeVisible();
  await expect(panel.locator('form')).toHaveCount(0);
  await advance('Continue');
  const confirmation = panel.locator('[name=reset-confirmation]');
  await confirmation.fill('ERASE DATA');
  await advance('Back');
  await expect(panel.getByRole('heading', { name: 'Before you erase' })).toBeVisible();
  await advance('Back');
  await panel.getByText('Reset settings', { exact: true }).click();
  await advance('Next');
  await expect(panel.getByText(/Type REMOVE ACCOUNTS to confirm/)).toBeVisible();
  await expect(confirmation).toHaveValue('');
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
    expect(sample.moving, path).toEqual(path === 'dashboard' ? [!reduced] : [false, !reduced]);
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
    env_variable: `FIELD_${i}`,
    label: `Field ${i}`,
    required: i < 2,
  }));
  const version = {
    label: 'Windows Version',
    type: 'text',
    env_variable: 'VERSION',
    required: true,
    options: Array.from({ length: 15 }, (_, i) => ({ label: `Version ${i}`, value: String(i) })),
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
    if (path === `/api/apps/${app.urn}`) {
      await gate;
      return route.fulfill({
        json: {
          info: { ...app, version: '1.0', form_fields: [...fields, disk, version], force_pull: true, dynamic_config: true, port: 8090 },
          metadata: {},
        },
      });
    }
    if (path === `/api/app-lifecycle/${app.urn}/install`) {
      installs.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true } });
    }
    if (path.includes('/i18n/')) return route.fulfill({ json: { APP_INSTALL_FORM_SUBMIT_INSTALL: 'Install' } });
    return route.fallback();
  });
  await page.goto('/app-store?view=apps');
  await page.getByRole('button', { name: 'Install Notes' }).click();
  const panel = page.locator('.store-install-confirm');
  await expect(panel.locator('.store-install-fields')).toHaveAttribute('aria-busy', 'true');
  await expect(panel).not.toHaveAttribute('data-confirmation-travel', '');
  const sibling = page.locator('button[aria-label="Install Calendar"]');
  await expect(sibling).toBeEnabled();
  for (const trigger of [sibling, page.locator('button[aria-label="Install Notes"]')]) {
    await expect(trigger).not.toHaveAttribute('aria-busy', 'true');
    await expect(trigger).not.toHaveClass(/btn-loading/);
  }
  const pending = await panel.boundingBox();
  if (!pending) throw new Error('Expected a visible install popup');
  releaseDetails();
  const account = panel.locator('input[name=FIELD_0]');
  await expect(account).toBeInViewport();
  const ready = await panel.boundingBox();
  expect(ready?.height).toBeCloseTo(pending.height, 0);
  expect(ready?.y).toBeCloseTo(pending.y, 0);
  const warning = await panel.locator('.alert').boundingBox();
  const gap = await panel.locator('form').evaluate((form) => {
    const alert = form.parentElement?.querySelector<HTMLElement>('.alert');
    return alert ? form.offsetTop - alert.offsetTop - alert.offsetHeight : 0;
  });
  const actions = await panel.locator('.orbis-action-choices').boundingBox();
  if (!ready || !warning || !actions) throw new Error('Expected the complete install form');
  const inset = warning.x - ready.x;
  expect(inset).toBeGreaterThanOrEqual(16);
  expect(ready.x + ready.width - warning.x - warning.width).toBeCloseTo(inset, 0);
  expect(actions.x + actions.width).toBeCloseTo(warning.x + warning.width, 0);
  expect(gap).toBe(16);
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
    if (path === `/api/apps/${app.urn}`)
      return route.fulfill({ json: { info: { ...app, description: 'Local notes' }, metadata: {}, app: { ...app, status: 'stopped', config: {} } } });
    if (path === `/api/apps/${app.urn}/template/diff`)
      return route.fulfill({ json: { hasChanges: comparison, current: 'a', template: 'b', localVersion: 1, templateVersion: 2 } });
    if (path === `/api/apps/${app.urn}/template/sync`) {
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
  await page.route('**/api/host-updates/packages', (route) =>
    route.fulfill({ json: { available: true, readiness: 'available', readyPackageCount: 1, packageCount: 1, packages: [] } }),
  );
  await page.goto('/updates');
  const toolbar = page.locator('.desktop-updates-toolbar');
  await expect(toolbar).toBeVisible();
  const count = toolbar.locator('.desktop-updates-tab-count');
  await expect(count).toHaveText('1');
  await expect(page.locator('[data-initial-startup]')).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const badge = await count.evaluate((node) => {
    const circle = node.getBoundingClientRect();
    const label = node.querySelector('.orbis-control-label');
    if (!label) throw new Error('Missing count label');
    const digit = label.getBoundingClientRect();
    return {
      x: Math.abs(digit.left + digit.width / 2 - circle.left - circle.width / 2),
      y: Math.abs(digit.top + digit.height / 2 - circle.top - circle.height / 2),
      height: digit.height / Number.parseFloat(getComputedStyle(node).fontSize),
    };
  });
  expect(Math.max(badge.x, badge.y)).toBeLessThan(0.4);
  // A full line box includes space for descenders and lifts the visible number.
  expect(badge.height).toBeLessThan(0.8);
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

test('Add custom app fades through blur without sliding or stacking pages', async ({ page, isMobile }) => {
  await page.goto('/apps');
  await expect(page.locator('[data-initial-startup]')).toHaveCount(0);
  const open = page.locator('.app-library-empty-actions button').first();
  const close = page.locator(isMobile ? '.desktop-dock-back' : '.custom-app-create-close');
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

test('the search field grows over the whole top bar and leaves it as it was', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.locator('.workspace-operations')).toBeVisible();
  const shadows = await page
    .locator('.workspace-widget-content > section')
    .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).boxShadow));
  expect(shadows.every((shadow) => shadow === 'none')).toBe(true);
  const edges = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((node) => {
        const { left, right } = node.getBoundingClientRect();
        return [Math.round(left), Math.round(right)];
      });
  const bar = await edges('.desktop-system-bar');
  await page.locator('.desktop-search-trigger').click();
  await expect(page.getByRole('combobox', { name: /^Search/ })).toBeFocused();
  await expect(page.locator('.ask-row').first()).toBeVisible();
  await expect.poll(() => edges('.ask-glide')).toEqual(bar);
  await expect.poll(() => edges('.ask-panel')).toEqual(bar);
  const columns = await page.evaluate(() =>
    ['.ask-query > input', '.ask-row-text'].map((selector) => Math.round(document.querySelector(selector)?.getBoundingClientRect().left ?? 0)),
  );
  expect(columns[0]).toBe(columns[1]);
  await page.keyboard.press('Escape');
  await expect(page.locator('.ask-layer')).toHaveCount(0);
  await expect(page.locator('.desktop-system-bar')).not.toHaveAttribute('data-ask');
  await expect(page.locator('.desktop-search-trigger')).toBeFocused();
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

test('the Orbis shortcut keeps one glass layer through the Home entrance', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop top bar');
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
    if (path === `/api/apps/${app.urn}`)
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
  await expect.poll(() => writes).toEqual([`/api/app-lifecycle/${app.urn}/jobs/${requestId}/cancel`]);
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

test('preset glass stays painted while a delayed full wallpaper replaces its preview', async ({ page }) => {
  let saved: unknown;
  await page.route('**/api/desktop-preferences', async (route) => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON();
    if (saved) return route.fulfill({ json: saved });
    return route.fallback();
  });
  let release: (() => void) | undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/wallpapers\/orange-v\d+(-1920)?\.webp$/, async (route) => {
    await hold;
    await route.fallback();
  });
  await page.goto('/settings?tab=customise');
  const surface = page.locator('.desktop-route-surface');
  const material = () => surface.evaluate((node) => getComputedStyle(node, '::before').backgroundImage);
  try {
    await page.locator('.appearance-preset-orange').click();
    await expect.poll(material).toMatch(/orange-v\d+-preview\.webp/);
  } finally {
    release?.();
  }
  const wallpaper = page.locator('.desktop > .desktop-wallpaper-layer img[data-wallpaper-displayed="true"]');
  await expect(wallpaper).toHaveAttribute('src', /orange-v\d+\.webp$/);
  expect(await material()).toMatch(/orange-v\d+-preview\.webp/);
  await page.locator('.appearance-preset-ocean').click();
  await expect.poll(material).toContain('/ocean-');
});

test('Monitor navigation uses the quiet selection while chart ranges retain the action colour', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop sidebar');
  await page.goto('/monitor');
  const tabs = page.locator('.monitor-section-tab-track');
  await expect(tabs).toBeVisible();
  await tabs.getByRole('tab', { name: 'Performance' }).click();
  const range = page.locator('.monitor-history-ranges').first();
  await expect(range).toBeVisible();
  const fill = (node: Element) => getComputedStyle(node).getPropertyValue('--orbis-selection-fill').trim();
  expect(await tabs.evaluate(fill)).toBe('');
  expect(await range.evaluate(fill)).not.toBe('');
});

test('a missed background check keeps Settings mounted and categories stable', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop sidebar');
  await page.goto('/dashboard');
  await page.locator('.desktop-dock-item[href="/settings"]').click();
  const list = page.locator('.settings-category-list');
  await expect(list).toBeVisible();
  const initial = await list.elementHandle();
  const height = await list.evaluate((node) => node.scrollHeight);
  for (const title of ['Logs', 'About', 'General']) {
    await list.getByText(title, { exact: true }).click();
    await expect(list).toHaveCSS('row-gap', '4px');
    expect(await list.evaluate((node) => node.scrollHeight)).toBe(height);
  }
  const name = page.locator('.settings-category-panel:not([hidden]) input[type="text"]:visible').first();
  await name.fill('Unsaved name');
  let calls = 0;
  await page.route('**/api/system/operation-status*', (route) =>
    ++calls <= 2 ? route.fulfill({ status: 503 }) : route.fulfill({ json: { state: 'idle' } }),
  );
  let checks = 0;
  await page.route('**/api/user-context*', (route) => (++checks === 1 ? undefined : route.fallback()));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Orbis will continue where you left off.')).toBeVisible({ timeout: 12000 });
  await expect.poll(() => calls, { timeout: 12000 }).toBeGreaterThan(2);
  await expect.poll(() => checks, { timeout: 12000 }).toBeGreaterThan(1);
  await expect(page.getByText('Orbis will continue where you left off.')).toHaveCount(0);
  await expect(list).toBeVisible();
  await expect(name).toHaveValue('Unsaved name');
  expect(await initial?.evaluate((node) => node.isConnected)).toBe(true);
});

test('a short outage keeps an unfinished custom app', async ({ page }) => {
  await page.goto('/apps');
  await page.locator('.app-library-empty-actions button').first().click();
  const name = page.locator('.custom-app-create-page input').first();
  await name.fill('Unfinished');
  let calls = 0;
  await page.route('**/api/system/operation-status*', (route) =>
    ++calls <= 2 ? route.fulfill({ status: 503 }) : route.fulfill({ json: { state: 'idle' } }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => calls, { timeout: 12000 }).toBeGreaterThan(2);
  await expect(page.getByText('Orbis will continue where you left off.')).toHaveCount(0);
  await expect(name).toHaveValue('Unfinished');
});

test('sections of the menu bar scroll only when a screen is too short for them', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Phone menu bar');
  for (const [viewport, scrolls] of [
    [{ width: 390, height: 844 }, false],
    [{ width: 320, height: 240 }, true],
  ] as const) {
    await page.setViewportSize(viewport);
    await page.goto('/settings?tab=about');
    const current = page.locator('.desktop-dock-item[href="/settings"]');
    await expect(current).toHaveAttribute('aria-expanded', 'false');
    await current.focus();
    await page.keyboard.press('Enter');
    const list = page.locator('.desktop-dock-sections');
    await expect(list).toHaveCSS('opacity', '1');
    expect(await list.evaluate((node) => node.hasAttribute('data-scrolls'))).toBe(scrolls);
    const items = list.getByRole('button');
    await expect(items.filter({ hasText: 'About' })).toBeInViewport({ ratio: 1 });
    await expect(items.filter({ hasText: 'About' })).toBeFocused();
    if (scrolls) expect(await list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await items.first().focus();
    await expect(items.first()).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        items.first().evaluate((node) => {
          const { left, top, width, height } = node.getBoundingClientRect();
          return document.elementFromPoint(left + width / 2, top + height / 2) === node;
        }),
      )
      .toBe(true);
  }
});

test('settings headings and categories stay aligned on wide and narrow windows', async ({ page }) => {
  const offCentre = (selector: string, icon: string, label: string) =>
    page.locator(`${selector}:visible`).evaluateAll(
      (rows, [icon, label]) =>
        rows.map((row) => {
          const middle = (part: string) => {
            const box = row.querySelector(part)?.getBoundingClientRect();
            if (!box) throw new Error(`Missing ${part}`);
            return box.y + box.height / 2;
          };
          return Math.abs(middle(icon) - middle(label));
        }),
      [icon, label],
    );
  const edges = (selector: string) =>
    page
      .locator(`${selector}:visible`)
      .evaluateAll((rows) => rows.map((row) => [row.getBoundingClientRect().left, row.getBoundingClientRect().right].map(Math.round).join()));
  const measure = async (heading: [string, string, string], row: [string, string, string]) => {
    await expect(page.locator(`${heading[0]}:visible`)).toHaveCount(1);
    await page.evaluate(() => document.fonts.ready);
    for (const part of [heading, row]) {
      await expect.poll(async () => Math.max(...(await offCentre(...part)))).toBeLessThanOrEqual(1);
    }
    const sides = await edges(row[0]);
    expect(sides.length).toBeGreaterThan(8);
    expect(new Set(sides).size).toBe(1);
    const cut = await page
      .locator(`${row[0]}:visible strong`)
      .evaluateAll((labels) => labels.filter((label) => label.scrollWidth > label.clientWidth + 1 && label.clientWidth > 0).length);
    expect(cut).toBe(0);
  };
  const heading: [string, string, string] = ['.desktop-page-heading', '.desktop-window-icon', '.desktop-page-label h1'];
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.goto('/settings?tab=general');
  await measure(heading, ['.settings-category-list > button', 'svg', 'strong']);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings');
  await measure(heading, ['.settings-index-card', '.settings-index-icon', 'span:last-child']);
  await page.locator('[data-settings-section="security"]').click();
  await expect.poll(async () => Math.max(...(await offCentre('.settings-mobile-heading', '.desktop-window-icon', 'h2')))).toBeLessThanOrEqual(1);
});

test('settings labels share the centre of their controls', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.route('**/api/system/orbis-release-channels*', (route) =>
    route.fulfill({
      json: {
        current: 'stable',
        channels: [
          { id: 'stable', available: true },
          { id: 'nightly', available: true },
        ],
      },
    }),
  );
  await page.goto('/dashboard');
  await page.locator('.desktop-dock-item[href="/settings"]').click();
  const list = page.locator('.settings-category-list');
  const centre = async (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((node) => {
        const { y, height } = node.getBoundingClientRect();
        return y + height / 2;
      });
  await list.getByText('Customisation', { exact: true }).click();
  await expect(page.locator('.appearance-matched-wallpaper')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const [text, button] of [
    ['#appearance-wallpaper', '.appearance-matched-wallpaper'],
    ['.appearance-auto-colours .form-check-label', '.appearance-auto-colours .switch-root'],
    ['.appearance-auto-colours p', '.appearance-auto-colours .switch-root'],
  ] as const) {
    await expect.poll(async () => Math.abs((await centre(text)) - (await centre(button)))).toBeLessThanOrEqual(1);
  }
  const controls = page.locator('.appearance :is(.orbis-colour-mode-choice, .appearance-choice):visible > button');
  const offsets = await controls.evaluateAll((buttons) =>
    buttons.map((button) => {
      const tile = button.getBoundingClientRect();
      const text = button.querySelector('span')?.getBoundingClientRect();
      const icon = button.querySelector('svg')?.getBoundingClientRect();
      if (!text) throw new Error('Missing setting label');
      return {
        label: button.textContent,
        horizontal: Math.abs((icon ?? text).left - tile.left - (tile.right - text.right)),
        vertical: Math.abs(text.top - tile.top - (tile.bottom - text.bottom)),
        icon: icon ? Math.abs(icon.top - tile.top - (tile.bottom - icon.bottom)) : 0,
      };
    }),
  );
  expect(offsets.map(({ label }) => label)).toEqual(
    expect.arrayContaining(['Light', 'Dark', 'System', 'Solid', 'Custom', 'Compact on scroll', 'Reduce motion']),
  );
  for (const { label, horizontal, vertical, icon } of offsets) {
    expect(Math.max(horizontal, vertical, icon), label ?? '').toBeLessThanOrEqual(1);
  }
  const selections = page.locator('.appearance-choice:visible .orbis-selection-background');
  await expect.poll(() => selections.count()).toBeGreaterThanOrEqual(3);
  for (const layer of await selections.all()) {
    await expect(layer).toHaveCSS('border-top-style', 'solid');
    await expect(layer).toHaveCSS('border-top-width', '1px');
  }
  await list.getByText('Updates', { exact: true }).click();
  const buttons = page.locator('.release-channel-switch button');
  await expect(buttons).toHaveCount(2);
  for (const button of await buttons.all()) {
    const offset = await button.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const label = node.querySelector('.orbis-control-label')?.getBoundingClientRect();
      if (!label) throw new Error('Missing channel label');
      return Math.abs(box.y + box.height / 2 - label.y - label.height / 2);
    });
    expect(offset).toBeLessThanOrEqual(1);
  }
});

test('CPU and Memory stay centred when sorting by pointer and keyboard', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop sidebar');
  await page.goto('/dashboard');
  await page.locator('.desktop-dock-item[href="/monitor"]').click();
  await page.getByRole('tab', { name: 'Usage', exact: true }).click();
  const sort = page.locator('.container-resources-sort:visible').first();
  await expect(sort).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const source of ['Containers', 'Host processes']) {
    await page.locator('.monitor-usage-source').getByText(source, { exact: true }).click();
    const cpu = sort.getByRole('button', { name: 'CPU' });
    await cpu.click();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(sort.getByRole('button', { name: 'Memory' })).toHaveAttribute('aria-pressed', 'true');
    const tiles = await sort.locator('button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        const label = button.querySelector('.orbis-control-label')?.getBoundingClientRect();
        if (!label) throw new Error('Missing sort label');
        return {
          width: rect.width,
          height: rect.height,
          x: Math.abs(rect.x + rect.width / 2 - label.x - label.width / 2),
          y: Math.abs(rect.y + rect.height / 2 - label.y - label.height / 2),
          decoration: getComputedStyle(button).textDecorationLine,
        };
      }),
    );
    expect(tiles).toHaveLength(2);
    const [first, second] = tiles;
    if (!first || !second) throw new Error('Missing sort options');
    expect(first.width).toBeCloseTo(second.width, 0);
    expect(first.height).toEqual(second.height);
    for (const tile of tiles) {
      expect(tile.x).toBeLessThanOrEqual(1);
      expect(tile.y).toBeLessThanOrEqual(1);
      expect(tile.decoration).toBe('none');
    }
  }
});

test('Home status labels stay centred with their markers', async ({ page }) => {
  const now = new Date().toISOString();
  const appUrn = 'anse:official';
  await page.route('**/api/desktop-preferences', (route) =>
    route.fulfill({
      json: {
        serverName: 'Server',
        preset: 'frost',
        density: 'comfortable',
        workspace: {
          order: ['applications', 'activity', 'storage', 'attention'],
          hidden: [],
          wide: ['applications'],
          pinnedApps: [appUrn],
          showAllApps: true,
        },
      },
    }),
  );
  await page.route('**/api/tasks', (route) =>
    route.fulfill({
      json: {
        tasks: [
          {
            id: '6bb28cc2-200e-4f7c-a6cb-32a3d301a4bd',
            appUrn,
            action: 'install',
            status: 'succeeded',
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            finishedAt: now,
          },
        ],
        sampledAt: now,
        storage: 'persistent',
        limit: 300,
        retentionDays: 30,
      },
    }),
  );
  await page.route('**/api/apps/installed*', (route) =>
    route.fulfill({
      json: {
        installed: [
          {
            info: { name: 'Anse', urn: appUrn, available: true, id: 'anse', categories: [] },
            app: { status: 'stopped', version: 1, appUrn },
            metadata: { latestVersion: 1 },
          },
        ],
      },
    }),
  );
  await page.route('**/api/system/containers*', (route) => route.fulfill({ json: { available: true, containers: [] } }));
  await page.goto('/dashboard');
  await expect(page.locator('.workspace-recent-tasks b')).toHaveText('Completed');
  await expect(page.locator('.workspace-app .docker-health')).toContainText('No container');
  await expect(page.locator('.home-attention-app small')).toHaveText('Stopped');
  await page.evaluate(() => document.fonts.ready);
  for (const selector of ['.workspace-recent-tasks b', '.workspace-app .docker-health', '.home-attention-app small']) {
    const metrics = await page.locator(selector).evaluate((row) => {
      const centre = (node: Element) => {
        const box = node.getBoundingClientRect();
        return box.y + box.height / 2;
      };
      const label = row.lastElementChild;
      const marker = row.firstElementChild;
      if (!label || !marker) throw new Error('Missing status content');
      return {
        marker: Math.abs(centre(marker) - centre(row)),
        text: Math.abs(centre(label) - centre(row)),
        trimmed:
          !CSS.supports('text-box: trim-both cap alphabetic') ||
          label.getBoundingClientRect().height < Number.parseFloat(getComputedStyle(label).fontSize),
      };
    });
    expect(metrics.marker).toBeLessThan(0.5);
    expect(metrics.text).toBeLessThan(0.5);
    expect(metrics.trimmed).toBe(true);
  }
});
