import { expect, test } from 'bun:test';
import { decidedBy, withoutDecided, withSaved } from './decides.js';

const five = { tokens: { accent: '#7a3fb8', surface: '#fbf7ff' }, dark: {}, schemes: [] };
const about = (manifest: Parameters<typeof decidedBy>[0], css = '', windows = false, scheme: string | null = null) =>
  decidedBy(manifest, { css, scheme, windows });

test('a theme that only brings colours leaves the wallpaper, the bars and the spacing', () => {
  expect(about(five)).toEqual({ parts: ['palette', 'mode'], mode: 'light' });
  expect(about({ ...five, dark: { surface: '#20182a' } })).toEqual({ parts: ['palette'], mode: null });
  expect(about(five, ':root[data-desktop-mode="dark"]{--x:1}').parts).toEqual(['palette']);
});

test('a theme that only rounds corners leaves everything', () => {
  expect(about({ tokens: { radius: 4 }, dark: {}, schemes: [] })).toEqual({ parts: [], mode: null });
});

test('a whole desktop decides everything it draws', () => {
  const desktop = { ...five, tokens: { ...five.tokens, background: '#3a6ea5', glass: false }, dark: { surface: '#34383f' }, limits: { gap: 8 } };
  expect(about(desktop, '', true)).toEqual({ parts: ['palette', 'wallpaper', 'glass', 'bars', 'spacing'], mode: null });
});

test('a colour scheme answers for itself', () => {
  const schemes = [{ id: 'night', name: 'Night', tokens: { surface: '#000000' }, dark: { surface: '#000000' }, wallpaper: 'assets/a.webp' }];
  const themed = { ...five, dark: { surface: '#20182a' }, schemes };
  expect(about(themed).mode).toBeNull();
  expect(about(themed, '', false, 'night')).toEqual({ parts: ['palette', 'mode', 'wallpaper'], mode: 'dark' });
});

test('what a theme decides is left out of an answer and comes back as it was saved', () => {
  const saved = { preset: 'ocean', density: 'compact', mode: 'dark', appearance: { accent: '#112233', textScale: 100 } };
  const shown = withoutDecided(saved, ['palette', 'spacing']);
  expect(shown).toEqual({ mode: 'dark', appearance: { textScale: 100 } });
  const sent = { ...shown, preset: 'blush', mode: 'light', appearance: { textScale: 120, accent: '#ffffff' } };
  expect(withSaved(sent, saved, ['palette', 'spacing'])).toEqual({
    preset: 'ocean',
    density: 'compact',
    mode: 'light',
    appearance: { accent: '#112233', textScale: 120 },
  });
  expect(saved.appearance).toEqual({ accent: '#112233', textScale: 100 });
});
