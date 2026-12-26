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
