import { describe, expect, test } from 'bun:test';
import {
  dockCells,
  dockCornerTray,
  dockEdge,
  dockFanLag,
  dockFanRadius,
  dockFanSpot,
  dockPositionAt,
  dockRise,
  dockSheet,
  dockStarts,
  dockStretch,
  dockTrack,
  dockTray,
} from './dock-geometry';

describe('dock pages', () => {
  test('name the current one and share the rest of a phone', () => {
    const { named, current, rest } = dockCells(6, 352, 125);
    expect(named).toBe(true);
    expect(current + rest * 5).toBeCloseTo(352);
    expect(dockCells(6, 740, 125).rest).toBe(76);
  });
  test('drop the name before any page gets too small to press', () => {
    expect(dockCells(6, 288, 125)).toEqual({ named: false, current: 48, rest: 48 });
  });
  test('sit side by side with the same gap', () => expect(dockStarts([90, 80, 100], 4)).toEqual([0, 94, 178]));
});

test('dock sections leave no gap at the end of a full set', () => {
  for (const [count, width] of [
    [2, 352],
    [6, 352],
    [12, 352],
    [12, 208],
  ] as const)
    expect(count % dockSheet(count, width).columns).toBe(0);
});

test('dock sections keep their full height until the room above the bar runs out', () => {
  const whole = dockSheet(12, 208).height;
  expect(dockSheet(12, 208, whole)).toMatchObject({ height: whole, scrolls: false });
  expect(dockSheet(12, 208, 150)).toMatchObject({ height: 150, scrolls: true });
  const least = dockSheet(1, 208).height;
  expect(dockSheet(12, 208, -40)).toMatchObject({ height: least, scrolls: true });
});

test('scroll progress starts at the top centre of the compact bar', () => {
  const track = dockTrack(48, 48, 16);
  expect(track.startsWith('M24.00 1.5')).toBe(true);
  expect(track).not.toContain('NaN');
});

describe('dock selection', () => {
  const starts = [0, 60, 120];
  const widths = [60, 60, 60];
  test('rests on an item and travels between items', () => {
    expect(dockEdge(starts, widths, 1, false)).toBe(60);
    expect(dockEdge(starts, widths, 1.5, true)).toBe(150);
  });
  test('finds the item under a finger and stops at both ends', () => {
    expect(dockPositionAt(starts, widths, 90)).toBe(1);
    expect(dockPositionAt(starts, widths, -40)).toBe(0);
    expect(dockPositionAt(starts, widths, 900)).toBe(2);
  });
});

describe('dock stretch', () => {
  test('gives less the further it is pulled and never leaves the screen', () => {
    expect(dockRise(0)).toBe(0);
    expect(dockRise(-40)).toBeLessThan(dockRise(-20));
    expect(dockRise(-40) - dockRise(-20)).toBeGreaterThan(dockRise(-20));
    expect(dockRise(-5000)).toBeGreaterThan(-20);
    expect(dockRise(5000)).toBeLessThan(9);
  });
  test('moves the pulled edge furthest', () => {
    for (const rise of [-18, 8]) {
      const { grow, shift } = dockStretch(rise);
      const near = Math.abs(shift) + grow / 2;
      const far = Math.abs(shift) - grow / 2;
      expect(near).toBeGreaterThan(far);
      expect(far).toBeGreaterThan(0);
      expect(near).toBeLessThanOrEqual(Math.abs(rise));
    }
    expect(dockStretch(0)).toEqual({ grow: 0, shift: 0 });
  });
});

test('an app tray overlaps its tiles instead of outgrowing its room', () => {
  expect(dockTray(0, false, 300).width).toBe(0);
  for (const compact of [false, true]) expect(dockTray(12, compact, 300).width).toBeLessThanOrEqual(300);
});

describe('corner menu', () => {
  test('fans from beside the button to above it and folds back into it', () => {
    expect(dockFanSpot(0, 6, 192, 1).x).toBeCloseTo(-192);
    expect(dockFanSpot(0, 6, 192, 1).y).toBeCloseTo(0);
    expect(dockFanSpot(5, 6, 192, 1).x).toBeCloseTo(0);
    expect(dockFanSpot(5, 6, 192, 1).y).toBeCloseTo(-192);
    for (let index = 0; index < 6; index++) {
      expect(Math.hypot(...Object.values(dockFanSpot(index, 6, 192, 0)))).toBeCloseTo(0);
      expect(dockFanLag(index, 6, 0)).toBe(0);
      expect(dockFanLag(index, 6, 1)).toBe(1);
    }
  });

  test('keeps open apps apart until the screen runs out', () => {
    expect(dockCornerTray(3, 188)).toMatchObject({ step: 8, width: 132 });
    expect(dockCornerTray(6, 188).width).toBeCloseTo(188);
    expect(dockCornerTray(0, 188).width).toBe(0);
  });

  test('widens for long names without leaving a narrow screen', () => {
    expect(dockFanRadius(6, 48, 320)).toBe(192);
    const radius = dockFanRadius(6, 80, 400);
    const [first, second] = [dockFanSpot(4, 6, radius, 1), dockFanSpot(5, 6, radius, 1)];
    expect(Math.hypot(second.x - first.x, second.y - first.y)).toBeGreaterThanOrEqual(89.9);
    expect(dockFanRadius(6, 200, 230)).toBe(230);
  });
});
