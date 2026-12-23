import { expect, test, type Page } from '@playwright/test';

test('the update fades in place and stays gone while the new dashboard checks readiness', async ({ page }) => {
  await returnFromUpdate(page, 'signed-out');
  await expect(page.locator('.desktop-auth')).toBeVisible();
});

test('the signed-in workspace opens even if the update tab stops animating', async ({ page }) => {
  await page.addInitScript(() => {
    const getAnimations = Element.prototype.getAnimations;
    Element.prototype.getAnimations = function (options) {
      const animations = getAnimations.call(this, options);
      if (this.matches('.orbis-startup-mark .orbis-logo-dot-layer')) {
        for (const animation of animations) animation.pause();
      }
      return animations;
    };
  });
  await returnFromUpdate(page, 'signed-in');
  await expect(page.locator('.workspace[data-startup-ready="true"]')).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard$/);
});

test('a slow but moving logo finishes before the updated workspace opens', async ({ page }) => {
  test.skip(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'Reduced motion skips the formation');
  await page.addInitScript(() => {
    if (location.pathname === '/updates') return;
    const finished = new Set<EventTarget>();
    document.addEventListener('animationstart', (event) => {
      if (event.animationName !== 'orbis-galaxy-gather' || !(event.target instanceof Element)) return;
      if (!event.target.closest('.orbis-startup-overlay')) return;
      for (const animation of event.target.getAnimations()) animation.playbackRate = 0.25;
    });
    document.addEventListener('animationend', (event) => {
      if (event.animationName !== 'orbis-galaxy-gather' || !(event.target instanceof Element)) return;
      if (!event.target.closest('.orbis-startup-overlay:not([data-completing])')) return;
      finished.add(event.target);
      sessionStorage.setItem('formed', String(finished.size));
    });
  });
  await returnFromUpdate(page, 'signed-in');
  expect(await page.evaluate(() => sessionStorage.getItem('formed'))).toBe('16');
  await expect(page.locator('.workspace[data-startup-ready="true"]')).toBeVisible();
});

test('an unresponsive session after verification gets one fresh dashboard request', async ({ page }) => {
  test.setTimeout(40000);
  await returnFromUpdate(page, 'stalled');
  await expect(page.locator('.workspace[data-startup-ready="true"]')).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard$/);
});

test('a failed downgrade waits for the original dashboard and returns without a click', async ({ page }) => {
  await returnFromUpdate(page, 'recovered');
  await expect(page.locator('.workspace[data-startup-ready="true"]')).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard$/);
});

async function returnFromUpdate(page: Page, mode: 'signed-out' | 'signed-in' | 'stalled' | 'recovered') {
  const signedIn = mode !== 'signed-out';
  const recovered = mode === 'recovered';
  let documents = 0;
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const currentTag = 'v0.9.14-beta.5';
  const targetTag = recovered ? 'v0.9.14-beta.4' : currentTag;
  const operation = recovered ? 'downgrade' : 'update';
  let complete = false;
  let queueReady = true;
  let waiting = false;
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    // Sentinel keeps answering while the dashboard is being replaced.
    if (!complete && path !== '/recovery/api/status' && path !== '/api/host-updates/status') return route.fulfill({ status: 503 });
    // During a rollback both progress feeds can arrive before the shared
    // operation status. That ordering must not replay the failed scene.
    if (recovered && documents === 2 && path === '/api/system/operation-status') await new Promise((resolve) => setTimeout(resolve, 120));
    if (mode === 'stalled' && documents === 2 && path === '/api/user-context') return;
    const job = recovered
      ? { id, targetTag, state: complete ? 'rolled-back' : 'recovering', phase: complete ? 'rolled-back' : 'recovering' }
      : { id, targetTag, state: complete ? 'complete' : 'running', phase: complete ? 'complete' : 'verifying' };
    const user = {
      isConfigured: true,
      isLoggedIn: signedIn,
      user: signedIn ? { id: 1, username: 'Operator', operator: true, hasSeenWelcome: true, locale: 'en' } : undefined,
      version: { current: currentTag, latest: currentTag, releases: [] },
      apps: [],
      stores: [],
      settings: { domain: 'orbis.test' },
      userSettings: { domain: 'orbis.test' },
      config: { domain: 'orbis.test' },
    };
    const replies: Record<string, unknown> = {
      '/api/system/operation-status': { state: 'idle' },
      '/recovery/api/status': {
        available: true,
        coreState: 'running',
        coreHealth: complete ? 'healthy' : 'starting',
        standalone: false,
        suspended: false,
        job: { ...job, download: null, component: null, issue: null },
      },
      '/api/host-updates/status': {
        available: true,
        enrolled: true,
        imageMatches: true,
        imageState: 'matches',
        coreState: 'running',
        coreHealth: 'healthy',
        currentTag,
        job,
      },
      '/api/system/build': { version: currentTag },
      '/api/health': { status: 'ok', details: { queue: { status: queueReady ? 'up' : 'down' } } },
      '/api/user-context': user,
      '/api/app-context': user,
      '/api/apps/installed': { installed: [] },
      '/api/desktop-preferences': { serverName: 'Server', preset: 'frost', density: 'comfortable' },
      '/api/desktop-preferences/onboarding': { complete: true },
    };
    if (path === '/api/health' && !queueReady) waiting = true;
    if (path === '/api/sse/app') return route.fulfill({ status: 204 });
    return path in replies ? route.fulfill({ json: replies[path] }) : route.fulfill({ status: 404 });
  });
  page.on('request', (request) => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    documents++;
    if (complete && documents === 2) queueReady = false;
  });
  await page.addInitScript(
    ({ id, targetTag, operation }) => {
      if (location.pathname === '/updates') {
        sessionStorage.setItem(
          'orbis-operation-continuity-v1',
          JSON.stringify({
            version: 1,
            jobId: id,
            operation,
            savedAt: Date.now(),
            phase: 'running',
            targetTag,
            corePhase: 'checking',
          }),
        );
        return;
      }
      // A final screenshot misses flashes that last only one frame after navigation.
      const sample = () => {
        if (document.querySelector('.recovery-scene')) sessionStorage.setItem('replayed', 'yes');
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    },
    { id, targetTag, operation },
  );
  await page.goto('/updates');
  await expect(page.locator('.recovery-update-readout output')).toHaveText(recovered ? 'Recovering Orbis' : 'Finishing the update');
  if (!recovered)
    await page.evaluate(() => {
      const stages = document.querySelector('.recovery-update-stages');
      const meter = document.querySelector('.recovery-update-readout .recovery-progress-bar');
      if (!stages || !meter) throw new Error('Missing update indicators');
      const row = stages.getBoundingClientRect().top;
      const bar = meter.getBoundingClientRect().top;
      const sample = () => {
        if (Number(getComputedStyle(stages).opacity) === 0) return;
        if (Math.abs(stages.getBoundingClientRect().top - row) > 1 || Math.abs(meter.getBoundingClientRect().top - bar) > 1)
          sessionStorage.setItem('jumped', 'yes');
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
  complete = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  if (recovered) await expect(page.locator('.recovery-update-readout output')).toHaveText('Orbis is ready');
  await expect.poll(() => waiting, { timeout: 10000 }).toBe(true);
  const loader = page.locator('.orbis-startup-overlay[data-workspace-space] .orbis-startup-title');
  await expect(loader).toBeVisible();
  await loader.evaluate((element) => element.setAttribute('data-continuity', 'yes'));
  queueReady = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => !sessionStorage.getItem('orbis-operation-continuity-v1'));
  await expect(loader).toHaveAttribute('data-continuity', 'yes');
  expect(await page.evaluate(() => [sessionStorage.getItem('jumped'), sessionStorage.getItem('replayed')])).toEqual([null, null]);
  if (mode === 'stalled') await expect.poll(() => documents, { timeout: 20000 }).toBe(3);
  await expect(page.locator('.orbis-startup-overlay')).toHaveCount(0, { timeout: 8000 });
  expect(documents).toBe(mode === 'stalled' ? 3 : 2);
}
