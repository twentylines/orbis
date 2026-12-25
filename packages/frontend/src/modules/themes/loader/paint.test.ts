import { expect, test } from 'vitest';
import { paletteOf, valueSheet, type Rgba } from './paint';

const from = (colours: Record<string, Rgba>) => (name: string) => colours[name] ?? null;

test('a theme that names two colours leaves everything else as it was', () => {
  const palette = paletteOf(from({ accent: [36, 94, 219, 1], surface: [255, 255, 255, 1] }), true);
  expect(palette['--desktop-base-accent']).toBe('rgb(36, 94, 219)');
  expect(palette['--desktop-base-action-ink']).toBe('rgb(255, 255, 255)');
  expect(palette['--desktop-base-ink']).toBe('rgb(20, 23, 28)');
  expect(palette).not.toHaveProperty('--desktop-base-negative');
  expect(palette).not.toHaveProperty('--desktop-line');
  expect(paletteOf(from({}), true)).toEqual({});
});

test('the text size of a theme and the one a person chose both count', () => {
  expect(valueSheet({ light: { 'font-size': 12 }, dark: {} }, () => undefined)).toContain(
    ':root{font-size:calc(100% * 0.75 * var(--orbis-text-scale))}',
  );
});

test('light bars get dark text, dark bars light text', () => {
  expect(paletteOf(from({ chrome: [236, 233, 216, 1] }), false)).toMatchObject({
    '--desktop-chrome-ink': 'rgb(20, 23, 28)',
    '--desktop-base-chrome': 'rgb(236, 233, 216)',
  });
  expect(paletteOf(from({ chrome: [10, 20, 80, 1] }), true)).toMatchObject({
    '--desktop-chrome-ink': 'rgb(255, 255, 255)',
    '--desktop-base-chrome': 'rgba(10, 20, 80, 0.86)',
  });
});

test('writes the values a style sheet can use, and the font only from the files of the theme', () => {
  const sheet = valueSheet(
    { light: { accent: '#245edb', radius: 4, font: 'assets/pixel.woff2', glass: false }, dark: { accent: '#88aaff' } },
    (path) => (path === 'assets/pixel.woff2' ? 'blob:font' : undefined),
  );
  expect(sheet).toContain(':root{--theme-accent:#245edb;--theme-radius:4px;--theme-font:"orbis-theme-font",system-ui,sans-serif}');
  expect(sheet).toContain(':root[data-desktop-mode="dark"]{--theme-accent:#88aaff}');
  expect(sheet).toContain('src:url("blob:font")');
  expect(sheet).not.toContain('glass');
  expect(valueSheet({ light: { font: 'assets/gone.woff2' }, dark: {} }, () => undefined)).not.toContain('@font-face');
});
