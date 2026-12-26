import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const source = path.resolve(import.meta.dirname, '..');
const read = (ending: string) =>
  readdirSync(source, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith(ending) && !file.includes('.test.'))
    .map((file) => ({ file, text: readFileSync(path.join(source, file), 'utf8') }));
const styles = read('.css');
const scripts = [...read('.ts'), ...read('.tsx')].map(({ text }) => text).join('\n');

const allowed: Record<string, number> = {
  'app.css': 6,
  'components/layouts/dashboard/layout.css': 6,
  'desktop/route-surface.css': 2,
  'desktop/theme.css': 17,
  'desktop/wallpaper.css': 2,
  'modules/app/containers/app-details-tabs/app-details-tabs.css': 1,
  'modules/settings/containers/sentinel-shutdown.css': 1,
  'modules/system-reset/system-reset.css': 2,
  'modules/themes/shell/question.css': 1,
  'modules/themes/shell/shell.css': 5,
};

const split = (text: string, cut: (char: string) => boolean) => {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if ('(['.includes(char)) depth++;
    if (')]'.includes(char)) depth--;
    if (!depth && cut(char)) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
};
const compounds = (selector: string) => split(selector, (char) => ' >+~'.includes(char));
const without = (compound: string, name: string) => {
  let out = compound;
  for (let at = out.indexOf(`:${name}(`); at >= 0; at = out.indexOf(`:${name}(`)) {
    let end = at + name.length + 2;
    for (let depth = 1; depth; end++) depth += out[end] === '(' ? 1 : out[end] === ')' ? -1 : 0;
    out = out.slice(0, at) + (name === 'not' || name === 'has' ? '' : `\u0000${out.slice(at + name.length + 2, end - 1)}\u0000`) + out.slice(end);
  }
  return out;
};
const named = (compound: string): boolean => {
  const bare = without(without(compound, 'not'), 'has');
  const inner = without(without(bare, 'where'), 'is').split('\u0000');
  if (/[.#[]|^[a-z]/i.test(inner.filter((_, at) => at % 2 === 0).join(''))) return true;
  const lists = inner.filter((_, at) => at % 2 === 1);
  return lists.length > 0 && lists.some((list) => split(list, (char) => char === ',').every((one) => named(compounds(one).at(-1) ?? '')));
};
const wide = (selector: string): boolean => {
  const all = compounds(selector);
  if (all.slice(0, -1).some((compound) => compound.includes(':has(')) && !named(all.at(-1) ?? '')) return true;
  return all.some((compound) =>
    without(without(compound, 'where'), 'is')
      .split('\u0000')
      .filter((_, at) => at % 2 === 1)
      .some((list) => split(list, (char) => char === ',').some(wide)),
  );
};

it('knows which :has() rules restyle a whole page', () => {
  expect(['.alert:has(> .alert-icon) > :not(.alert-icon)', ':where(a:has(> b) ~ c) :where(d > *)', '.a:has(.b) *'].filter(wide)).toHaveLength(3);
  expect(
    [
      ':is(.alert > *):not(.alert-icon):is(.alert-icon ~ *, :has(~ .alert-icon))',
      ':where(a:has(> b)) :where(d > :is(svg, img))',
      '.a:has(.b) > p',
    ].filter(wide),
  ).toEqual([]);
});

const wideNow = new Set([
  'desktop/command-search.css: .desktop-system-bar:has(.desktop-search-trigger[data-search-open="true"]) > :not(.desktop-system-actions, .desktop-system-material)',
  'desktop/command-search.css: .desktop-system-bar:has(.desktop-search-trigger[data-search-open="true"]) .desktop-system-actions > :not(.desktop-toolbar-action)',
  'desktop/command-search.css: .desktop-system-bar:has(.desktop-search-trigger[data-search-open="true"]) .desktop-toolbar-content > *',
  'components/recovery-progress/wake-button.css: .recovery-scene[data-departing="true"] [data-wake]:not(:has(.wake-space[data-ready])) > :not(.wake-space, .wake-button)',
  'components/welcome/welcome.css: .desktop-auth-setup:has(> .theme-wallpaper) .orbis-setup-progress-label > :last-child',
  'modules/themes/shell/shell.css: .theme-shell:has(.desktop-widgets) [part~="desktop.icons"] > :not(.shell-dragged)',
]);

it('styles something named after every :has(), so one new element does not restyle the whole page', () => {
  const rules = styles.flatMap(({ file, text }) =>
    [...text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g)]
      .map(([, selector = '']) => selector.trim())
      .filter((selector) => selector.includes(':has(') && !selector.startsWith('@'))
      .flatMap((selector) =>
        split(selector, (char) => char === ',')
          .filter(wide)
          .map((one) => `${file}: ${one}`),
      ),
  );
  expect(rules.filter((rule) => !wideNow.has(rule))).toEqual([]);
});

it('adds no html:has() or body:has(), which Chrome checks again whenever anything is added to the page', () => {
  const found = Object.fromEntries(
    styles
      .map(({ file, text }) => [file, text.match(/(?:html|body|:root)(?:\[[^\]]*\]|:not\([^)]*\)|:root)*:has\(/g)?.length ?? 0] as const)
      .filter(([, count]) => count),
  );
  for (const [file, count] of Object.entries(found)) expect(count, file).toBeLessThanOrEqual(allowed[file] ?? 0);
});

it('sets every body mark the styles ask for', () => {
  const marks = new Set(styles.flatMap(({ text }) => [...text.matchAll(/\[data-has-([a-z-]+)\]/g)].map(([, name]) => name)));
  expect([...marks].filter((name) => !scripts.includes(`useBodyMark('${name}'`))).toEqual([]);
});
