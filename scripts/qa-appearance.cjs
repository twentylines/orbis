const assert = require('node:assert/strict');

async function settleNative(page, selector) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const finite = document.getAnimations().filter((animation) => {
      const timing = animation.effect?.getComputedTiming();
      return timing && Number.isFinite(timing.endTime) && timing.endTime <= 4000 && animation.playState !== 'finished';
    });
    let timeout;
    try {
      await Promise.race([
        Promise.all(finite.map((animation) => animation.finished.catch(() => undefined))),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Finite navigation or machine animation did not finish')), 4500);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  });
  await page.evaluate(async (target) => {
    const surface = document.querySelector(target);
    let previous = '';
    let stable = 0;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 60)));
      const box = surface.getBoundingClientRect();
      const machine = surface.querySelector('.desktop-host-machine')?.getBoundingClientRect();
      const frame = document.querySelector('.desktop-route-window');
      const content = frame?.querySelector('.desktop-window-content');
      const current = [
        scrollX,
        scrollY,
        frame?.scrollTop || 0,
        content?.scrollTop || 0,
        box.x,
        box.y,
        box.width,
        box.height,
        machine?.x || 0,
        machine?.y || 0,
        machine?.width || 0,
        machine?.height || 0,
      ]
        .map((number) => Math.round(number * 10) / 10)
        .join(',');
      stable = current === previous ? stable + 1 : 0;
      if (stable >= 3) return;
      previous = current;
    }
    throw new Error('Native status geometry did not settle');
  }, selector);
}

async function inspectSurface(page, surface) {
  return page.locator(surface === 'home' ? '.workspace-activity' : '.desktop-host-overview').evaluate((element, kind) => {
    const box = (node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
    };
    const resolveColor = (property, variable) => {
      const probe = document.createElement('span');
      Object.assign(probe.style, { position: 'absolute', width: '0', height: '0', visibility: 'hidden' });
      probe.style.setProperty(property, `var(${variable})`);
      element.append(probe);
      const result = getComputedStyle(probe).getPropertyValue(property);
      probe.remove();
      return result;
    };
    const splitGradient = (value) => {
      const parts = [];
      let depth = 0;
      let start = 0;
      for (let index = 0; index < value.length; index++) {
        if (value[index] === '(') depth++;
        else if (value[index] === ')') depth--;
        else if (value[index] === ',' && depth === 0) {
          parts.push(value.slice(start, index).trim());
          start = index + 1;
        }
      }
      parts.push(value.slice(start).trim());
      return parts;
    };
    const luminance = (color) => {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext('2d');
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const data = [...context.getImageData(0, 0, 1, 1).data];
      const linear = data.slice(0, 3).map((value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return { color, rgba: data, luminance: linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722 };
    };
    const style = getComputedStyle(element);
    const heading = element.querySelector('h2');
    const muted = element.querySelector(kind === 'home' ? '.workspace-section-heading p' : '.desktop-host-overview-readings span');
    const gradient = style.backgroundImage;
    const gradientBody = gradient.match(/^linear-gradient\((.*)\)$/)?.[1];
    const colors = gradientBody ? splitGradient(gradientBody).filter((value) => CSS.supports('color', value)) : [];
    const gradientColors = colors.map(luminance);
    const surfaceBox = box(element);
    const wordIssues = [];
    const paintIssues = [];
    let wordCount = 0;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!parent || parent.closest('[aria-hidden="true"],.visually-hidden,.sr-only,svg,script,style') || !parent.getClientRects().length) continue;
      const text = node.textContent;
      for (const match of text.matchAll(/[A-Za-z][A-Za-z'-]{3,}/g)) {
        wordCount++;
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
        if (new Set(rects.map((rect) => Math.round(rect.y))).size > 1) wordIssues.push({ word: match[0], reason: 'fractured' });
        if (
          rects.some(
            (rect) =>
              rect.left < surfaceBox.left - 1 ||
              rect.right > surfaceBox.right + 1 ||
              rect.top < surfaceBox.top - 1 ||
              rect.bottom > surfaceBox.bottom + 1,
          )
        )
          paintIssues.push({ word: match[0], reason: 'outside-card' });
        const whole = parent.closest('.orbis-whole-word');
        if (whole && whole.scrollWidth > whole.clientWidth + 1) wordIssues.push({ word: match[0], reason: 'ellipsis' });
      }
    }
    const bar = document.querySelector('.desktop-system-bar');
    const dock = document.querySelector('.desktop-dock');
    const frame = element.closest('.desktop-route-window');
    const content = frame?.querySelector('.desktop-window-content');
    const windowBar = frame?.querySelector('.desktop-window-bar');
    const labels =
      kind === 'home'
        ? [
            ...element.querySelectorAll(
              '.workspace-gauge > span:last-child,.workspace-network-heading,.workspace-status-storage > span,.workspace-status-storage > small',
            ),
          ].map((node) => node.textContent.trim())
        : [...element.querySelectorAll('.desktop-host-overview-readings span')].map((node) => node.textContent.trim());
    const nodeOverflow = [
      ...element.querySelectorAll(
        'h2,p,strong,.workspace-gauge > span:last-child,.workspace-network-heading,.workspace-network-rate,.workspace-status-storage > span,.workspace-status-storage > small,.desktop-host-overview-readings span',
      ),
    ]
      .filter((node) => !node.closest('[aria-hidden="true"]') && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1)
      .map((node) => ({ tag: node.tagName, className: node.className }));
    const grid = kind === 'home' ? document.querySelector('.workspace-grid') : null;
    const launcher = grid?.querySelector('.workspace-apps');
    const launcherEnd = launcher?.lastElementChild;
    return {
      surface: kind,
      card: surfaceBox,
      heading: heading.textContent.trim(),
      labels,
      wordCount,
      wordIssues,
      paintIssues,
      nodeOverflow,
      background: gradient,
      gradientColors,
      backgroundLuminance: gradientColors.length ? gradientColors.reduce((sum, item) => sum + item.luminance, 0) / gradientColors.length : null,
      colors: { ink: style.color, heading: getComputedStyle(heading).color, muted: getComputedStyle(muted).color, edge: style.borderTopColor },
      readingColors: [...element.querySelectorAll(kind === 'home' ? '.workspace-dial strong' : '.desktop-host-overview-readings strong')].map(
        (node) => getComputedStyle(node).color,
      ),
      expectedBackground: resolveColor('background-image', '--desktop-status-background'),
      expectedColors: {
        ink: resolveColor('color', '--desktop-ink'),
        muted: resolveColor('color', '--desktop-status-muted'),
        edge: resolveColor('color', '--desktop-edge'),
      },
      bar: box(bar),
      dock: box(dock),
      outerScroll: { x: scrollX, y: scrollY },
      documentWidth: document.documentElement.scrollWidth,
      workspace: grid
        ? {
            grid: box(grid),
            defaultLayout: grid.dataset.defaultLayout === 'true',
            gap: Number.parseFloat(getComputedStyle(grid).columnGap),
            widgets: [...grid.querySelectorAll(':scope > .workspace-widget')].map((node) => ({
              id: node.dataset.widget,
              ...box(node),
            })),
            launcher: launcher
              ? {
                  ...box(launcher),
                  minHeight: getComputedStyle(launcher).minHeight,
                  forcedBlank: launcherEnd
                    ? Math.max(0, box(launcher).bottom - box(launcherEnd).bottom - Number.parseFloat(getComputedStyle(launcher).paddingBottom))
                    : null,
                }
              : null,
          }
        : null,
      frame: frame
        ? {
            ...box(frame),
            navigation: frame.dataset.windowNavigation,
            mode: frame.dataset.windowMode,
            scrollTop: frame.scrollTop,
            contentScrollTop: content.scrollTop,
            header: box(windowBar),
            headerScrollHeight: windowBar.scrollHeight,
            headerClientHeight: windowBar.clientHeight,
            transitionName: getComputedStyle(frame).viewTransitionName,
            contentTransitionName: getComputedStyle(content).viewTransitionName,
            background: getComputedStyle(frame).backgroundColor,
            filter: getComputedStyle(frame).backdropFilter,
            headerFilter: getComputedStyle(windowBar).backdropFilter,
            dockFilter: getComputedStyle(dock).backdropFilter,
            topFilter: getComputedStyle(bar).backdropFilter,
            border: getComputedStyle(frame).borderTopColor,
            controls: frame.querySelectorAll('.desktop-window-controls,.desktop-window-resize,.desktop-window-resume').length,
            toolbar: frame.querySelectorAll('[role="toolbar"]').length,
          }
        : null,
    };
  }, surface);
}

async function appearanceGeometry(page) {
  return page.evaluate(() => {
    const box = (e) => {
      const r = e.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const words = (e) => {
      const issues = [];
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const n = walker.currentNode;
        if (n.parentElement.closest('svg,.visually-hidden,[hidden],[aria-hidden="true"]')) continue;
        for (const m of n.textContent.matchAll(/[A-Za-z]{2,}/g)) {
          const r = document.createRange();
          r.setStart(n, m.index);
          r.setEnd(n, m.index + m[0].length);
          const rects = [...r.getClientRects()].filter((r) => r.width && r.height);
          if (new Set(rects.map((r) => Math.round(r.top * 10))).size > 1) issues.push(m[0]);
        }
      }
      return issues;
    };
    const settings = document.querySelector('.desktop-settings');
    const frame = settings.closest('.desktop-route-window');
    const header = frame.querySelector('.desktop-window-bar');
    const icon = header.querySelector('.desktop-window-icon');
    const nav = settings.querySelector('.nav-tabs');
    const divider = nav.closest('.card-header');
    const section = settings.querySelector('[aria-labelledby="appearance-mode"]');
    const group = section.querySelector('.appearance-modes');
    const tabs = [...nav.querySelectorAll('button')].filter((e) => e.offsetWidth && e.offsetHeight);
    const buttons = [...group.querySelectorAll('button')].map((e) => {
      const label = e.querySelector('strong');
      const glyph = e.querySelector('svg');
      const range = document.createRange();
      range.selectNodeContents(label);
      const ink = range.getBoundingClientRect();
      const s = getComputedStyle(e);
      return {
        text: label.textContent,
        pressed: e.getAttribute('aria-pressed'),
        box: box(e),
        glyph: box(glyph),
        ink: { left: ink.left, right: ink.right, top: ink.top, bottom: ink.bottom },
        words: words(label),
        padding: [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].map(Number.parseFloat),
        transform: s.transform,
      };
    });
    const chrome = (e) => {
      const s = getComputedStyle(e);
      return {
        background: s.backgroundColor,
        backgroundImage: s.backgroundImage,
        backdrop: s.backdropFilter,
        borderWidths: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth],
        borderColours: [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor],
        shadow: s.boxShadow,
        transition: s.viewTransitionName,
      };
    };
    return {
      viewport: { width: innerWidth, height: innerHeight },
      overflow: document.documentElement.scrollWidth > innerWidth,
      settings: box(settings),
      icon: box(icon),
      nav: box(nav),
      note: box(settings.querySelector('.appearance-note')),
      section: box(section),
      form: box(group),
      nameForm: box(settings.querySelector('.appearance-name')),
      presetForm: box(settings.querySelector('.appearance-presets')),
      divider: { ...box(divider), y: divider.getBoundingClientRect().bottom - Number.parseFloat(getComputedStyle(divider).borderBottomWidth) / 2 },
      lastTabBottom: Math.max(...tabs.map((e) => e.getBoundingClientRect().bottom)),
      buttons,
      chrome: {
        bar: chrome(document.querySelector('.desktop-system-bar')),
        dock: chrome(document.querySelector('.desktop-dock')),
        frame: chrome(frame),
        header: chrome(header),
      },
      navigation: frame.dataset.windowNavigation,
    };
  });
}

function checkAppearance(g) {
  const near = (a, b, message) => assert.ok(Math.abs(a - b) <= 1, `${message}: ${a} vs ${b}`);
  assert.equal(g.overflow, false, 'Appearance must not overflow');
  for (const key of ['icon', 'nav', 'note', 'section']) near(g[key].left, g.settings.left, `${key} shared left gutter`);
  for (const key of ['nav', 'note', 'section']) near(g[key].right, g.settings.right, `${key} shared right gutter`);
  near(g.form.left, g.nameForm.left, 'Mode and name form columns');
  near(g.form.left, g.presetForm.left, 'Mode and preset form columns');
  near(g.form.right, g.presetForm.right, 'Mode form right edge');
  assert.ok(g.divider.y - g.lastTabBottom >= 8, 'Divider must clear all tab/More rows');
  assert.deepEqual(
    g.buttons.map((b) => b.text),
    ['Light', 'Dark', 'Follow system'],
  );
  assert.deepEqual(
    g.buttons.map((b) => b.pressed),
    ['false', 'false', 'true'],
  );
  const rows = [];
  for (const b of g.buttons) {
    assert.deepEqual(b.words, [], 'Mode labels require whole words');
    assert.ok(
      b.ink.left >= b.box.left + 8 && b.ink.right <= b.box.right - 8 && b.ink.top >= b.box.top + 8 && b.ink.bottom <= b.box.bottom - 8,
      'Mode label needs real interior padding',
    );
    assert.ok(b.glyph.left >= b.box.left + 8 && b.glyph.right <= b.box.right - 8, 'Mode icon needs edge room');
    const horizontal = b.ink.left - b.glyph.right;
    const vertical = b.ink.top - b.glyph.bottom;
    assert.ok(horizontal >= 8 || vertical >= 8, 'Mode text must clear its icon');
    assert.ok(b.box.left >= g.form.left - 1 && b.box.right <= g.form.right + 1, 'Mode button within form');
    let row = rows.find((r) => Math.abs(r[0].box.top - b.box.top) < 1);
    if (!row) {
      row = [];
      rows.push(row);
    }
    row.push(b);
  }
  const columns = Math.max(...rows.map((row) => row.length));
  for (const row of rows) {
    near(row[0].box.left, g.form.left, 'Mode row starts at form gutter');
    if (row.length === columns) near(row.at(-1).box.right, g.form.right, 'Complete mode row ends at form gutter');
    assert.ok(Math.max(...row.map((b) => b.box.bottom)) - Math.min(...row.map((b) => b.box.bottom)) <= 1, 'Mode buttons share row bottom');
  }
  for (const key of ['bar', 'dock']) {
    const c = g.chrome[key];
    assert.equal(c.backdrop, 'blur(28px) saturate(1.45)');
    assert.ok(c.background.startsWith('rgba(') && !c.background.endsWith(', 1)'), 'Chrome must be translucent');
    assert.ok(
      c.borderColours.every((colour) => colour === 'rgba(0, 0, 0, 0)'),
      'No chrome rims',
    );
    assert.ok(!c.shadow.includes('inset'), 'No inset chrome sheen');
  }
  if (g.navigation === 'desktop') {
    assert.equal(g.chrome.header.backdrop, 'blur(28px) saturate(1.45)');
    assert.equal(g.chrome.frame.background, 'rgba(0, 0, 0, 0)');
    assert.equal(g.chrome.frame.transition, 'none');
    assert.ok(g.chrome.frame.borderColours.every((c) => c === 'rgba(0, 0, 0, 0)'));
    assert.ok(!g.chrome.frame.shadow.includes('inset'));
  }
}

module.exports = { inspectSurface, settleNative, appearanceGeometry, checkAppearance };
