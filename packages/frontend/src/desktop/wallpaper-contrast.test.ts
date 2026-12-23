import { describe, expect, test } from 'bun:test';
import { wallpaperTextColour, type WallpaperSample } from './wallpaper-contrast';

function sample(pixel: (x: number, y: number) => [number, number, number, number]): WallpaperSample {
  const data = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y += 1) for (let x = 0; x < 16; x += 1) data.set(pixel(x, y), (y * 16 + x) * 4);
  return { pixels: { width: 16, height: 16, sourceWidth: 1600, sourceHeight: 1600, data }, fit: 'cover', x: 50, y: 0, dim: 0 };
}
const viewport = { width: 800, height: 800 };
const region = { left: 40, top: 80, width: 240, height: 100 };
const base = [0, 0, 0] as const;

describe('wallpaper text contrast', () => {
  test('session ink follows the visible shade and dim layers rather than the unshaded photograph', () => {
    const bright = sample(() => [245, 245, 245, 255]);
    expect(wallpaperTextColour(bright, viewport, region, base, false)).toBe('#000000');
    expect(wallpaperTextColour({ ...bright, shade: [5, 15, 25, 0.75] }, viewport, region, base, false)).toBe('#ffffff');
    const dark = sample(() => [15, 25, 35, 255]);
    const paleTint = { ...dark, shade: [240, 245, 250, 0.85] as const };
    expect(wallpaperTextColour(paleTint, viewport, region, base, false)).toBe('#000000');
    expect(wallpaperTextColour({ ...paleTint, dim: 0.7 }, viewport, region, base, false)).toBe('#ffffff');
  });

  test('plain session ink chooses the stronger colour without relying on a shadow for a mixed bright photograph', () => {
    const mixed = sample((x) => (x < 2 ? [60, 60, 60, 255] : [245, 245, 245, 255]));
    const area = { left: 0, top: 0, width: 800, height: 800 };
    expect(wallpaperTextColour(mixed, viewport, area, base, false)).toBe('#000000');
    expect(
      wallpaperTextColour(
        sample(() => [15, 25, 35, 255]),
        viewport,
        area,
        base,
        false,
      ),
    ).toBe('#ffffff');
  });

  test('uses light text on a dark image and dark text on a bright image regardless of interface mode', () => {
    expect(
      wallpaperTextColour(
        sample(() => [25, 39, 42, 255]),
        viewport,
        region,
        base,
      ),
    ).toBe('#ffffff');
    expect(
      wallpaperTextColour(
        sample(() => [235, 225, 205, 255]),
        viewport,
        region,
        base,
      ),
    ).toBe('#10181b');
  });
  test('samples the text region, so headings on different parts of one image can use different colours', () => {
    const image = sample((x) => (x < 8 ? [15, 20, 25, 255] : [235, 235, 235, 255]));
    expect(wallpaperTextColour(image, viewport, region, base)).toBe('#ffffff');
    expect(wallpaperTextColour(image, viewport, { ...region, left: 480 }, base)).toBe('#10181b');
  });
  test('a small link on a dark rock stays readable beside a heading on bright sky', () => {
    const image = sample((x) => (x < 13 ? [185, 185, 185, 255] : [18, 18, 18, 255]));
    expect(wallpaperTextColour(image, viewport, { left: 40, top: 100, width: 200, height: 40 }, base)).toBe('#10181b');
    expect(wallpaperTextColour(image, viewport, { left: 680, top: 100, width: 100, height: 40 }, base)).toBe('#ffffff');
  });
  test('protects the dark edge of a heading that crosses foreground and dimmed sky', () => {
    const image = { ...sample((x) => (x < 3 ? [25, 25, 25, 255] : [172, 172, 172, 255])), dim: 0.18 };
    expect(wallpaperTextColour(image, viewport, { left: 0, top: 0, width: 800, height: 80 }, base)).toBe('#ffffff');
  });
  test('uses shadow-supported light ink when a mixed photograph defeats both plain colours', () => {
    const image = sample((x) => (x < 8 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    expect(wallpaperTextColour(image, viewport, { left: 0, top: 0, width: 800, height: 80 }, base)).toBe('#ffffff');
  });
  test('session labels choose the stronger plain colour without relying on a shadow', () => {
    const image = sample((x) => (x < 8 ? [90, 90, 90, 255] : [255, 255, 255, 255]));
    const across = { left: 0, top: 0, width: 800, height: 80 };
    expect(wallpaperTextColour(image, viewport, across, base)).toBe('#ffffff');
    expect(wallpaperTextColour(image, viewport, across, base, false)).toBe('#000000');
  });
  test('plain black preserves contrast over midtone wallpaper where near-black and white both fall below AA', () => {
    const midtone = sample((x) => (x < 8 ? [120, 120, 120, 255] : [155, 155, 155, 255]));
    expect(wallpaperTextColour(midtone, viewport, { left: 0, top: 0, width: 800, height: 80 }, base, false)).toBe('#000000');
  });
  test('honours cover cropping and the saved horizontal position', () => {
    const image = sample((x) => (x < 8 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const narrow = { width: 200, height: 800 };
    const heading = { left: 10, top: 30, width: 180, height: 80 };
    expect(wallpaperTextColour({ ...image, x: 0 }, narrow, heading, base)).toBe('#ffffff');
    expect(wallpaperTextColour({ ...image, x: 100 }, narrow, heading, base)).toBe('#10181b');
  });
  test('honours vertical positioning and dimming', () => {
    const image = sample((_, y) => (y < 8 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const wide = { width: 800, height: 200 };
    expect(wallpaperTextColour({ ...image, y: 0 }, wide, region, base)).toBe('#ffffff');
    expect(wallpaperTextColour({ ...image, y: 100 }, wide, region, base)).toBe('#10181b');
    expect(wallpaperTextColour({ ...image, y: 100, dim: 0.8 }, wide, region, base)).toBe('#ffffff');
  });
  test('includes contained gutters and transparent custom artwork', () => {
    const image = sample(() => [0, 0, 0, 0]);
    expect(wallpaperTextColour(image, viewport, region, [250, 250, 250])).toBe('#10181b');
    const contained = { ...image, fit: 'contain' as const, pixels: { ...image.pixels, sourceWidth: 3200 } };
    expect(wallpaperTextColour(contained, viewport, { ...region, top: 10 }, base)).toBe('#ffffff');
  });
  test('does not replace a hidden or offscreen heading fallback', () => {
    const image = sample(() => [0, 0, 0, 255]);
    expect(wallpaperTextColour(image, viewport, { ...region, height: 0 }, base)).toBeNull();
    expect(wallpaperTextColour(image, viewport, { ...region, top: 1000 }, base)).toBeNull();
  });
});

test('white-first session labels stay white on brown stone and switch on a clearly pale background', () => {
  for (const rgb of [
    [171, 119, 73],
    [199, 148, 96],
    [145, 145, 145],
  ]) {
    const image = sample(() => [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0, 255]);
    expect(wallpaperTextColour(image, viewport, region, base, false, true)).toBe('#ffffff');
  }
  for (const rgb of [
    [245, 245, 245],
    [239, 224, 196],
  ]) {
    const image = sample(() => [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0, 255]);
    expect(wallpaperTextColour(image, viewport, region, base, false, true)).toBe('#000000');
  }
});
