import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const rules = (path: string) =>
  [...readFileSync(path, 'utf8').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector = '', body = '']) => ({ selector: selector.trim(), body }));

it('keeps a long menu inside the screen and lets it scroll', () => {
  const menu = rules('src/components/ui/dropdown.css').find(({ body }) => body.includes('--orbis-menu-offset-y: -4px'))?.body;
  expect(menu).toMatch(/max-height:\s*var\(--radix-dropdown-menu-content-available-height\)/);
  expect(menu).toMatch(/overflow-y:\s*auto/);
});

it('gives no pale surface to a button with a light label when it is pointed at', () => {
  const pointed = rules('src/components/ui/Dialog/Dialog.css').find(({ selector }) =>
    /\.btn:not\([^)]*\):is\(:hover, :focus-visible\)$/.test(selector),
  );
  for (const filled of ['.btn-primary', '.btn-success', '.btn-danger', '.btn-warning']) expect(pointed?.selector).toContain(filled);
});

it('cuts long app names in the Home drawer and in recent operations instead of letting them overlap', () => {
  const name = rules('src/modules/dashboard/home/editor/home-editor.css').find(
    ({ selector }) => selector === '.home-pieces[data-apps] .home-piece-name',
  );
  expect(name?.body).toMatch(/max-width:\s*calc\(/);
  const list = rules('src/modules/dashboard/pages/dashboard.css').find(({ selector }) => selector.startsWith('.workspace-recent-tasks,'));
  expect(list?.body).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
});

it('styles the menus of Sentinel, which loads nothing of the dashboard', () => {
  const page = readFileSync('recovery/recovery.css', 'utf8');
  expect(page).toContain('components/ui/dropdown.css');
});
