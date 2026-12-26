import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync('src/components/notifications/orbis-toaster.css', 'utf8');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector = '', body = '']) => ({ selector: selector.trim(), body }));

it('puts a button beside a message only when it has no reason below it, and never in a theme', () => {
  const beside = rules
    .filter(({ body }) => /grid-template-columns:\s*minmax\(0, 1fr\) auto/.test(body))
    .filter(({ selector }) => selector.includes('message'));
  expect(beside).toHaveLength(1);
  expect(beside[0]?.selector).toContain(':not(:has(> [part~="notification.title"]))');
  expect(beside[0]?.selector).toContain(':root:not([data-notices])');
});
