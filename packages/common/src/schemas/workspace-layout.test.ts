import { type } from 'arktype';
import { expect, test } from 'bun:test';
import { homeGridSchema, toolbarActionIds, toolbarOrderSchema, workspaceLayoutSchema } from './workspace-layout';

test('toolbar layout is a complete permutation and rejects nonactions', () => {
  expect(toolbarOrderSchema.allows([...toolbarActionIds].reverse())).toBe(true);
  expect(toolbarOrderSchema.allows([...toolbarActionIds, 'brand'])).toBe(false);
  expect(toolbarOrderSchema.allows(['mode', 'mode', 'battery', 'search', 'connection', 'logout'])).toBe(false);
});
test('workspace layout survives JSON roundtrip with bounded future metadata and rejects unsafe keys', () => {
  const layout = { version: 1, appView: 'icons', widgets: { activity: { columns: 3, height: 480 }, 'future-widget': { columns: 2, height: 240 } } };
  expect(workspaceLayoutSchema.assert(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
  for (const widgets of [
    JSON.parse('{"__proto__":{"columns":2,"height":240}}'),
    { constructor: { columns: 2, height: 240 } },
    { activity: { columns: 4, height: Number.POSITIVE_INFINITY } },
    { activity: { columns: 1, height: 320 } },
    { activity: { columns: 4, height: 320.5 } },
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`widget-${i}`, { columns: 2, height: 320 }])),
  ])
    expect(workspaceLayoutSchema.allows({ ...layout, widgets })).toBe(false);
});
test('the grid of Home keeps known tiles once, inside its columns, and drops what a newer version added', () => {
  const grid = {
    version: 1,
    wide: {
      columns: 6,
      tiles: [
        { id: 'applications', x: 0 },
        { id: 'activity', x: 4 },
        { id: 'w:clock0001', x: 0, w: 2 },
      ],
    },
    phone: { columns: 2, tiles: [{ id: 'activity', x: 0 }] },
    small: ['activity'],
    only: { clock0001: 'Media' },
  };
  expect(homeGridSchema.assert(JSON.parse(JSON.stringify({ ...grid, later: 1 })))).toEqual(grid as never);
  for (const wide of [
    { columns: 5, tiles: [] },
    { columns: 6, tiles: [{ id: 'activity', x: 6 }] },
    { columns: 6, tiles: [{ id: 'constructor', x: 0 }] },
    {
      columns: 6,
      tiles: [
        { id: 'activity', x: 0 },
        { id: 'activity', x: 2 },
      ],
    },
    { columns: 6, tiles: Array.from({ length: 65 }, (_, i) => ({ id: `w:tile${String(i).padStart(4, '0')}`, x: 0 })) },
  ])
    expect(homeGridSchema({ ...grid, wide })).toBeInstanceOf(type.errors);
});
