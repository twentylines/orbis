import { expect, test } from '@playwright/test';
import { applyAppearanceRuntime } from '../packages/frontend/src/desktop/appearance-runtime';

// A high-contrast wallpaper makes a clipped backdrop visible even when a
// natural wallpaper would hide the seam. No signed-in session is needed.
test('empty header areas keep the pane colour during scroll and navigation', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop panes scroll behind a fixed title');
  await page.setViewportSize({ width: 1280, height: 740 });
  await page.setContent(`<!doctype html><html data-orbis-header-glass="true"><meta name="viewport" content="width=device-width, initial-scale=1"><body>
    <div class="desktop orbis-theme">
      <nav class="desktop-system-bar"></nav>
      <main class="desktop-main">
        <section class="desktop-view desktop-view-app desktop-route-page" data-window-navigation="page" data-header-internal-scroll="true" data-route-section="settings">
          <div class="desktop-route-surface"></div>
          <div class="desktop-route-foreground">
            <header class="desktop-page-heading"><div class="desktop-page-label"><h1>Settings</h1></div></header>
            <div class="desktop-window-content"><div class="fixture-scroll"><div class="fixture-rows"></div></div></div>
          </div>
        </section>
      </main>
    </div></body></html>`);
  for (const file of ['components/layouts/dashboard/layout.css', 'desktop/wallpaper.css', 'desktop/route-surface.css']) {
    await page.addStyleTag({ path: `packages/frontend/src/${file}` });
  }
  await page.addStyleTag({
    content: `
    * { box-sizing: border-box; transition: none !important; animation: none !important }
    body { margin: 0 }
    .desktop {
      --desktop-inset: 36px;
      --desktop-route-header-height: 74px;
      --desktop-wallpaper-base: #906070;
      --orbis-wallpaper-image: repeating-linear-gradient(90deg, #a7cbde 0 14px, #532038 14px 28px);
      --desktop-pane-filter: blur(36px) saturate(1.35);
      --desktop-pane-surface: #211520e6;
      background: var(--orbis-wallpaper-image);
      color: white;
    }
    .desktop[data-desktop-mode="light"] { --desktop-pane-surface: #fff6f6e6; color: #401322 }
    .fixture-scroll { height: 400px; overflow: auto }
    .fixture-rows { width: 180px; margin: 90px 0 0 380px; height: 1400px; background: repeating-linear-gradient(transparent 0 12px, currentColor 12px 17px) }
  `,
  });
  const title = page.locator('.desktop-page-heading');
  for (const mode of ['light', 'dark']) {
    await page.locator('.desktop').evaluate((node, theme) => {
      node.dataset.desktopMode = theme;
    }, mode);
    for (const [section, scroll] of [
      ['settings', 0],
      ['monitor', 140],
      ['apps', 1],
      ['app-store', 120],
      ['updates', 0],
    ] as const) {
      await page.locator('section').evaluate((node, route) => {
        node.dataset.routeSection = route;
        node.querySelector('.desktop-window-content')?.animate([{ transform: 'translateX(24px)' }, { transform: 'none' }], 250);
      }, section);
      await page.locator('.fixture-scroll').evaluate((node, top) => {
        node.scrollTop = top;
      }, scroll);
      const bounds = await title.boundingBox();
      if (!bounds) throw new Error('Missing route heading');
      // Sample empty columns spanning both sides of the former shadow edge.
      const png = await page.screenshot({ clip: { x: bounds.x + 245, y: bounds.y + 2, width: 80, height: 120 }, scale: 'css' });
      const range = await page.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) throw new Error('Missing canvas');
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
        // Compare narrow vertical strips. Average across four neighbouring
        // pixels to reject compositor dithering while retaining single-row seams.
        let largest = 0;
        for (let x = 0; x < image.width; x += 4) {
          let low = 255;
          let high = 0;
          for (let i = x * 4 + 1; i < pixels.length; i += image.width * 4) {
            const green = ((pixels[i] ?? 0) + (pixels[i + 4] ?? 0) + (pixels[i + 8] ?? 0) + (pixels[i + 12] ?? 0)) / 4;
            low = Math.min(low, green);
            high = Math.max(high, green);
          }
          largest = Math.max(largest, high - low);
        }
        return largest;
      }, png.toString('base64'));
      expect(range, `${mode} ${section}`).toBeLessThanOrEqual(3);
    }
  }
});

test('system bar stays steady on navigation and blurs content scrolling beneath it', async ({ page, isMobile }) => {
  await page.setContent(`<!doctype html><html data-orbis-transparency="glass" data-orbis-header-glass="true">
    <meta name="viewport" content="width=device-width, initial-scale=1"><body>
    <div class="desktop orbis-theme">
      <header class="desktop-system-bar"><span class="desktop-system-material" aria-hidden="true"></span>Orbis</header>
      <main class="desktop-main"><section></section></main>
      <nav class="desktop-dock" data-ready><div class="desktop-dock-glass" style="inset: 0"></div></nav>
    </div></body></html>`);
  for (const file of [
    'components/layouts/dashboard/layout.css',
    'desktop/dock.css',
    'desktop/wallpaper.css',
    'desktop/route-surface.css',
    'desktop/command-search.css',
  ]) {
    await page.addStyleTag({ path: `packages/frontend/src/${file}` });
  }
  await page.addStyleTag({
    content: `
    body { margin: 0 }
    .desktop {
      --desktop-inset: 24px;
      --desktop-wallpaper-base: black;
      --orbis-wallpaper-image: linear-gradient(90deg, #951010, #151560);
      background: var(--orbis-wallpaper-image);
      --desktop-chrome-opaque: #1a1213;
      --desktop-chrome: #1a121380;
      --desktop-dock-surface: #08080899;
      --desktop-dock-filter: blur(16px);
      --desktop-glass-chrome-blur: blur(16px) saturate(1.25);
    }
    .desktop[data-desktop-mode="light"] { --desktop-chrome: #fff5f580; --desktop-chrome-opaque: #fff5f5 }
    .desktop-system-bar { animation: none }
    .desktop-dock { --orbis-dock-bottom: 18px; width: 280px; height: 74px; animation: none; transition: none }
    /* Route windows start below the bar. On Home the page can scroll underneath it. */
    .desktop-main section { position: fixed; inset: 112px 0 0; background: black; }
  `,
  });
  const bar = page.locator('.desktop-system-bar');
  const box = await bar.boundingBox();
  if (!box) throw new Error('Missing bar');
  const dock = await page.locator('.desktop-dock').boundingBox();
  if (!dock) throw new Error('Missing dock');
  const dockClip = { x: Math.floor(dock.x + dock.width / 2 - 30), y: Math.floor(dock.y + dock.height / 2), width: 60, height: 12 };
  const clip = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2), width: 60, height: 12 };
  for (const theme of ['dark', 'light']) {
    await page.locator('.desktop').evaluate((node, mode) => {
      node.dataset.desktopMode = mode;
    }, theme);
    const baseline = await page.screenshot({ clip });
    const material = bar.locator('.desktop-system-material');
    expect(await material.evaluate((node) => getComputedStyle(node).backdropFilter)).toContain('blur(16px)');
    expect(await material.evaluate((node) => getComputedStyle(node, '::before').content)).toBe('none');
    const glass = page.locator('.desktop-dock-glass');
    expect(await glass.evaluate((node) => getComputedStyle(node).backdropFilter)).toContain('blur(16px)');
    expect(await glass.evaluate((node) => getComputedStyle(node, '::before').content)).toBe('none');
    const dockBaseline = await page.screenshot({ clip: dockClip });
    const shadow = await bar.evaluate((node) => getComputedStyle(node).boxShadow);
    for (const route of ['apps', 'app-store', 'monitor', 'updates', 'settings', 'home']) {
      await page.locator('section').evaluate((node, name) => {
        node.classList.toggle('desktop-route-page', name !== 'home');
        node.dataset.routeSection = name;
        node.style.background = name === 'home' ? 'black' : 'white';
        for (const animation of node.getAnimations()) animation.cancel();
        const motion = node.animate(
          [
            { opacity: 0, transform: 'translateY(90px)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 250, fill: 'both' },
        );
        motion.pause();
      }, route);
      expect(await bar.evaluate((node) => getComputedStyle(node).boxShadow)).toBe(shadow);
      for (const time of [0, 125, 250]) {
        await page.locator('section').evaluate((node, ms) => {
          const motion = node.getAnimations()[0];
          if (!motion) throw new Error('Missing page animation');
          motion.currentTime = ms;
        }, time);
        if (time === 250 && route !== 'home') {
          expect((await page.screenshot({ clip: dockClip })).equals(dockBaseline), `live dock ${theme} ${route}`).toBe(false);
        }
        const frame = await page.screenshot({ clip });
        if (!frame.equals(baseline)) {
          // Compare the tint across the strip, averaging out GPU dithering.
          const delta = await page.evaluate(
            async (images) => {
              const pixels = await Promise.all(
                images.map(async (png) => {
                  const image = new Image();
                  image.src = `data:image/png;base64,${png}`;
                  await image.decode();
                  const ctx = document.createElement('canvas').getContext('2d');
                  if (!ctx) throw new Error('Missing canvas');
                  ctx.drawImage(image, 0, 0);
                  const data = ctx.getImageData(0, 0, image.width, image.height).data;
                  return [0, 1, 2].map((channel) => {
                    let sum = 0;
                    for (let i = channel; i < data.length; i += 4) sum += data[i];
                    return sum / (image.width * image.height);
                  });
                }),
              );
              return pixels[0].reduce((max, value, index) => Math.max(max, Math.abs(value - pixels[1][index])), 0);
            },
            [baseline.toString('base64'), frame.toString('base64')],
          );
          expect(delta, `${theme} ${route} ${time}ms`).toBeLessThanOrEqual(1);
        }
      }
    }
    const section = page.locator('section');
    await section.evaluate((node) => {
      node.style.top = '0';
      node.style.background = 'repeating-linear-gradient(90deg, black 0 2px, white 2px 4px)';
    });
    const blurred = await page.screenshot({ clip });
    expect(blurred.equals(baseline)).toBe(false);
    await material.evaluate((node) => node.style.setProperty('--desktop-glass-chrome-blur', 'blur(0px)'));
    expect((await page.screenshot({ clip })).equals(blurred)).toBe(false);
    await material.evaluate((node) => node.style.removeProperty('--desktop-glass-chrome-blur'));
    await section.evaluate((node) => {
      node.style.removeProperty('top');
      node.style.background = 'black';
    });
    const behindHome = await page.screenshot({ clip: dockClip });
    await page.locator('.desktop').evaluate((node) => node.style.setProperty('--orbis-wallpaper-image', 'linear-gradient(lime, lime)'));
    expect((await page.screenshot({ clip: dockClip })).equals(behindHome)).toBe(true);
    expect((await page.screenshot({ clip })).equals(baseline), `wallpaper visible (mobile: ${isMobile})`).toBe(false);
    await page.locator('.desktop').evaluate((node) => node.style.removeProperty('--orbis-wallpaper-image'));
  }
});

test('Home and route card corners hide untinted layers at fractional positions', async ({ page }) => {
  await page.setContent(`<!doctype html><html data-orbis-header-glass="true"><meta name="viewport" content="width=device-width, initial-scale=1"><body>
    <div class="desktop workspace"><div class="workspace-widget">
      <div class="workspace-widget-content"><div class="workspace-widget-material"></div><section class="workspace-apps"></section></div>
    </div>
    <div class="desktop-route-surface"></div>
    </div></body></html>`);
  for (const file of ['desktop/wallpaper.css', 'desktop/route-surface.css', 'modules/dashboard/pages/dashboard.css']) {
    await page.addStyleTag({ path: `packages/frontend/src/${file}` });
  }
  await page.addStyleTag({
    content: `
    * { transition: none !important; animation: none !important; }
    body { margin: 0; background: #111; }
    .desktop {
      --desktop-wallpaper-base: white;
      --desktop-pane-surface: rgb(10 10 10 / .93);
      --desktop-home-surface: rgb(10 10 10 / .93);
      --orbis-wallpaper-image: linear-gradient(white, white);
      --desktop-pane-filter: blur(12px);
    }
    .desktop-route-surface, .workspace-widget { position: absolute; top:72px; width:246px; left:var(--test-position); }
    .desktop-route-surface { top:212px; height:120px; border-radius:26px 26px 0 0; z-index:0; }
    .workspace-apps { box-sizing:border-box; height:120px; }
  `,
  });
  for (const x of [30, 30.35, 30.625]) {
    await page.locator('.desktop').evaluate((node, x) => {
      node.style.setProperty('--test-position', `${x}px`);
    }, x);
    const edge = await page.screenshot({ clip: { x: 26, y: 68, width: 40, height: 194 } });
    const { peak, corners } = await page.evaluate(async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const ctx = document.createElement('canvas').getContext('2d');
      if (!ctx) throw new Error('Missing canvas');
      ctx.canvas.width = image.width;
      ctx.canvas.height = image.height;
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
      let peak = 0;
      for (let index = 0; index < pixels.length; index += 4) peak = Math.max(peak, pixels[index] ?? 0);
      const red = (x: number, y: number) => pixels[4 * (Math.floor((y * image.height) / 194) * image.width + Math.floor((x * image.width) / 40))];
      return { peak, corners: [red(8, 8), red(8, 148)] };
    }, edge.toString('base64'));
    expect(corners).toEqual([17, 17]);
    expect(peak).toBeGreaterThan(17);
    expect(peak).toBeLessThan(32);
  }
});

test('the top bar covers its entire interior and clips its glass layers together', async ({ page }) => {
  await page.setContent(`<!doctype html><html data-orbis-transparency="glass"><meta name="viewport" content="width=device-width, initial-scale=1">
    <body><div class="desktop">
      <header class="desktop-system-bar"><span class="desktop-system-material"></span></header>
    </div></body></html>`);
  for (const file of ['components/layouts/dashboard/layout.css', 'desktop/wallpaper.css']) {
    await page.addStyleTag({ path: `packages/frontend/src/${file}` });
  }
  // Check the full rounded silhouette, including the antialiased edge.
  await page.addStyleTag({
    content: `
      body, .desktop { margin: 0; background: black; --desktop-inset: 24px; --desktop-chrome: #777 }
      .desktop-system-bar { animation: none; box-shadow: none }
    `,
  });
  const bar = page.locator('.desktop-system-bar');
  for (const width of [390, 1199, 1350]) {
    await page.setViewportSize({ width, height: 800 });
    const radius = await bar.evaluate((node) => Number.parseFloat(getComputedStyle(node).borderTopLeftRadius));
    const png = await bar.screenshot({ scale: 'css' });
    const errors = await page.evaluate(
      async ({ base64, radius }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const { width, height } = image;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Missing canvas');
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, width, height).data;
        let holes = 0;
        let fringe = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const dx = Math.max(0, radius - Math.min(x, width - 1 - x));
            const dy = Math.max(0, radius - Math.min(y, height - 1 - y));
            const green = pixels[i + 1] ?? 0;
            if (Math.hypot(dx, dy) < radius - 2 && Math.abs(green - 119) > 2) holes++;
            if ((pixels[i] ?? 0) > green + 4) fringe++;
          }
        }
        return { holes, fringe };
      },
      { base64: png.toString('base64'), radius },
    );
    expect(errors, `bar at ${width}px`).toEqual({ holes: 0, fringe: 0 });
  }
});

test('bar and dock independently tint the wallpaper and the live page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.setContent(`<!doctype html><body><div class="desktop">
    <header class="desktop-system-bar"><span class="desktop-system-material"></span></header>
    <nav class="desktop-dock" data-ready><div class="desktop-dock-glass" style="inset: 0"></div></nav>
  </div></body>`);
  for (const file of ['desktop/theme.css', 'components/layouts/dashboard/layout.css', 'desktop/dock.css', 'desktop/wallpaper.css']) {
    await page.addStyleTag({ path: `packages/frontend/src/${file}` });
  }
  await page.addStyleTag({
    content: `
      body { margin: 0 }
      html[data-desktop-mode] .desktop { --desktop-inset: 24px; background: #b4b4b4; --workspace-wallpaper-dim: 0; --orbis-wallpaper-image: linear-gradient(#b4b4b4, #b4b4b4) }
      .desktop-system-bar, .desktop-dock { animation: none; transition: none }
      .desktop-dock { --orbis-dock-bottom: 18px; width: 280px; height: 74px }
    `,
  });
  // Check painted pixels. Reading just the tint alpha misses an opposing
  // brightness filter that can leave the glass unchanged through most of a drag.
  for (const mode of ['dark', 'light']) {
    await page.locator('html').evaluate((root, mode) => {
      root.dataset.desktopMode = mode;
    }, mode);
    for (const [bar, dock] of [
      [47, 60],
      [47, 30],
      [47, 0],
      [47, 100],
      [100, 60],
      [0, 60],
    ] as const) {
      await page.addScriptTag({
        content: `(${applyAppearanceRuntime})({ materialMode: 'custom', chromeBlur: 0, chromeOpacity: ${bar}, dockOpacity: ${dock} }, '${mode}')`,
      });
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const png = await page.screenshot({ scale: 'css' });
      const errors = await page.evaluate(
        async ({ base64, bar, dock }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${base64}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Missing canvas');
          return ['.desktop-system-material', '.desktop-dock-glass'].map((selector) => {
            const layer = document.querySelector(selector);
            if (!layer) throw new Error(selector);
            const top = selector === '.desktop-system-material';
            const opacity = top ? bar : dock;
            const brightness = Number(getComputedStyle(layer).backdropFilter.match(/brightness\(([\d.]+)\)/)?.[1] ?? 1);
            const contrast = Number(getComputedStyle(layer).backdropFilter.match(/contrast\(([\d.]+)\)/)?.[1] ?? 1);
            const wallpaper = top && bar > 0 ? 180 * 0.46 : ((180 - 127.5) * contrast + 127.5) * brightness;
            const rect = layer.getBoundingClientRect();
            ctx.drawImage(image, Math.floor(rect.x + rect.width / 2) - 4, Math.floor(rect.y + rect.height / 2) - 4, 8, 8, 0, 0, 8, 8);
            const pixels = ctx.getImageData(0, 0, 8, 8).data;
            const pixel = [0, 1, 2].map((channel) => {
              let sum = 0;
              for (let i = channel; i < pixels.length; i += 4) sum += pixels[i];
              return sum / 64;
            });
            const tint = (top ? getComputedStyle(layer, '::after') : getComputedStyle(layer)).backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [];
            return Math.max(...[0, 1, 2].map((i) => Math.abs(pixel[i] - Math.round(wallpaper + ((tint[i] - wallpaper) * opacity) / 100))));
          });
        },
        { base64: png.toString('base64'), bar, dock },
      );
      expect(Math.max(...errors), `${mode} bar ${bar}% dock ${dock}%`).toBeLessThanOrEqual(2);
    }
  }
});
