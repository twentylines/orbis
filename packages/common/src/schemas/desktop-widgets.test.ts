import { describe, expect, it } from 'bun:test';
import { arrangeWidgets, type Box, firstDesktopWidgets, freeSpot, maximumDesktopWidgets, placeOf, validDesktopWidgets } from './desktop-widgets';

const area = { width: 1280, height: 770 };
const small = { width: 160, height: 160 };
const sizes = (...keys: string[]) => new Map(keys.map((key) => [key, small]));
const icons: Box[] = Array.from({ length: 8 }, (_none, row) => ({ x: 8, y: 8 + row * 79, width: 75, height: 75 }));
const meet = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const apart = (boxes: Box[]) => boxes.every((box, at) => boxes.slice(at + 1).every((other) => !meet(box, other)));

describe('the widgets of a desktop', () => {
  it('takes what the desktop saves and nothing else', () => {
    expect(validDesktopWidgets(firstDesktopWidgets)).toBe(true);
    expect(validDesktopWidgets([])).toBe(true);
    const one = { key: 'abcdefgh', widget: 'clock', size: 'small', at: { from: 'left', x: 1, y: 2 }, only: 'Data' };
    expect(validDesktopWidgets([one])).toBe(true);
    for (const wrong of [
      { ...one, key: 'short' },
      { ...one, size: 'bar' },
      { ...one, at: { from: 'top', x: 1, y: 2 } },
      { ...one, at: { from: 'left', x: -1, y: 2 } },
      { ...one, at: { from: 'left', x: 1.5, y: 2 } },
      { ...one, only: '' },
      { ...one, widget: 'w'.repeat(61) },
    ])
      expect(validDesktopWidgets([wrong])).toBe(false);
    expect(validDesktopWidgets([one, one])).toBe(false);
    expect(validDesktopWidgets(Array.from({ length: maximumDesktopWidgets + 1 }, (_none, at) => ({ ...one, key: `widget${at + 10}` })))).toBe(false);
  });

  it('lines new ones up from the top right, below each other and then to the left', () => {
    const shown = arrangeWidgets(
      ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key })),
      sizes('a', 'b', 'c', 'd', 'e'),
      area,
      icons,
    );
    expect([...shown.values()].map(({ x, y }) => [x, y])).toEqual([
      [1108, 12],
      [1108, 182],
      [1108, 352],
      [1108, 522],
      [938, 12],
    ]);
  });

  it('keeps its side on another screen and comes back when there is room again', () => {
    const at = placeOf({ x: 1000, y: 600, ...small }, area);
    expect(at).toEqual({ from: 'right', x: 120, y: 600 });
    const on = (width: number, height: number) => arrangeWidgets([{ key: 'a', at }], sizes('a'), { width, height }, []).get('a');
    expect(on(1920, 1050)).toMatchObject({ x: 1640, y: 600 });
    expect(on(800, 500)).toMatchObject({ x: 520, y: 340 });
    expect(on(1280, 770)).toMatchObject({ x: 1000, y: 600 });
    expect(placeOf({ x: 100, y: 5, ...small }, area)).toEqual({ from: 'left', x: 100, y: 5 });
  });

  it('never covers an icon or another widget while there is room', () => {
    const widgets = Array.from({ length: 10 }, (_none, at) => ({ key: String(at), at: { from: 'left' as const, x: 10, y: 20 } }));
    const shown = [...arrangeWidgets(widgets, sizes(...widgets.map(({ key }) => key)), area, icons).values()];
    expect(shown).toHaveLength(10);
    expect(apart([...icons, ...shown])).toBe(true);
    expect(shown.every(({ x, y }) => x >= 0 && y >= 0 && x + 160 <= area.width && y + 160 <= area.height)).toBe(true);
  });

  it('does not move away from an icon that stands between two pixels', () => {
    const icon = { x: 200.4, y: 0.4, width: 75.3, height: 75 };
    expect(freeSpot({ x: 40, y: 0 }, { width: 161, height: 160 }, area, [icon])).toEqual({ x: 40, y: 0 });
    expect(freeSpot({ x: 199, y: 0 }, { width: 185, height: 180 }, area, [{ x: 125, y: 40, width: 75, height: 75 }])).toEqual({ x: 199, y: 0 });
    expect(freeSpot({ x: 42, y: 0 }, { width: 161, height: 160 }, area, [icon])).not.toEqual({ x: 42, y: 0 });
  });

  it('takes what is measured now as sizes only', () => {
    const measured = new Map([['a', { x: 0, y: 0, ...small }]]);
    expect(arrangeWidgets([{ key: 'a' }], measured, area, []).get('a')).toEqual({ x: 1108, y: 12, ...small });
  });

  it('stays in reach when there is no room at all', () => {
    expect(freeSpot({ x: 900, y: 900 }, small, { width: 100, height: 100 }, [])).toEqual({ x: 0, y: 0 });
    expect(freeSpot({ x: 50, y: 50 }, small, { width: 200, height: 200 }, [{ x: 0, y: 0, width: 200, height: 200 }])).toEqual({ x: 40, y: 40 });
  });
});
