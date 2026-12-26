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

it('keeps whatever a message shows as its icon inside the place a theme gives it', () => {
  const place = rules.find(({ selector }) => selector === '.orbis-notification-icon')?.body;
  expect(place).toMatch(/--app-logo-size:\s*min\(100%, 36px\)/);
  expect(place).toMatch(/grid-template:\s*minmax\(0, 1fr\) \/ minmax\(0, 1fr\)/);
  const inside = rules.find(({ selector }) => selector === '.orbis-notification-icon > *')?.body;
  expect(inside).toMatch(/max-width:\s*100%/);
  expect(inside).toMatch(/max-height:\s*100%/);
});
