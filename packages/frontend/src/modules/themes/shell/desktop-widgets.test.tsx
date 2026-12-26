import type { DesktopWidget } from '@runtipi/common/schemas/desktop-widgets';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AddWidgetDialog } from './add-widget-dialog';
import { useWidgetMenu } from './desk-widgets-here';
import { DesktopWidgets } from './desktop-widgets';

const world = vi.hoisted(() => ({
  saved: undefined as DesktopWidget[] | undefined,
  sync: 'saved',
  tell: (): void => undefined,
  home: [] as { key: string; widget: string; size: string }[],
  only: {} as Record<string, string>,
  broken: false,
  refresh: vi.fn(),
}));
vi.mock('@/desktop/preferences', async () => {
  const { useReducer } = await import('react');
  return {
    useDesktopPreferences: () => {
      const [, draw] = useReducer((count: number) => count + 1, 0);
      world.tell = draw;
      return {
        preferences: { workspace: { pinnedApps: ['films:s'], grid: { only: world.only }, desktopWidgets: world.saved } },
        syncState: world.sync,
        update: ({ workspace }: { workspace: { desktopWidgets?: DesktopWidget[] } }) => {
          expect(workspace).toMatchObject({ pinnedApps: ['films:s'] });
          world.saved = workspace.desktopWidgets;
          draw();
        },
      };
    },
  };
});
const library = [
  { id: 'clock', name: 'Clock', sizes: ['bar', 'small', 'medium'] },
  { id: 'disks', name: 'Disks', sizes: ['medium', 'large'] },
  { id: 'note', name: 'Note', sizes: ['bar'] },
];
vi.mock('@/modules/widgets/widget-data', () => ({
  useWidgetAbout: (id?: string) => ({
    ...(library.find((one) => one.id === id) ?? { sizes: [] }),
    refresh: id === 'disks' ? world.refresh : undefined,
  }),
  useWidgetList: () => ({ data: { widgets: library.map(({ id, ...manifest }) => ({ id, active: { ok: true, manifest } })) }, isPending: false }),
  useWidgetPlace: () => ({ content: { widgets: world.home }, ready: true }),
}));
vi.mock('@/modules/widgets/widget-view', async () => {
  const { createContext } = await import('react');
  return {
    FoldContext: createContext(''),
    Widget: ({ id, size, only }: { id: string; size: string; only?: string }) => {
      if (world.broken) throw new Error('A widget nobody expected');
      return <p>{[id, size, only].filter(Boolean).join(' ')}</p>;
    },
  };
});

const area = { width: 1280, height: 770 };
beforeEach(() => {
  Object.assign(world, { saved: undefined, sync: 'saved', home: [], only: {}, broken: false });
  const own = (name: string, read: (element: HTMLElement) => number) =>
    vi.spyOn(HTMLElement.prototype, name as 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return read(this);
    });
  const isFrame = (element: HTMLElement) => element.dataset.deskWidget !== undefined;
  own('offsetWidth', (element) => (isFrame(element) ? 180 : area.width));
  own('offsetHeight', (element) => (isFrame(element) ? 180 : area.height));
  own('offsetLeft', (element) => Number.parseFloat(element.style.left) || 0);
  own('offsetTop', (element) => Number.parseFloat(element.style.top) || 0);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(area.width);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(area.height);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const texts = () => [...document.querySelectorAll('[data-desk-widget]')].map(({ textContent }) => textContent);
const spots = () => [...document.querySelectorAll<HTMLElement>('[data-desk-widget]')].map(({ style }) => [style.left, style.top]);

test('a new desktop starts with a clock and the load, once it is known that nobody removed them', () => {
  world.sync = 'loading';
  render(<DesktopWidgets column={false} />);
  expect(texts()).toEqual([]);
  world.sync = 'saved';
  act(() => world.tell());
  expect(texts()).toEqual(['clock small', 'system-load small']);
  expect(spots()).toEqual([
    ['1088px', '12px'],
    ['1088px', '202px'],
  ]);
  expect(world.saved).toBeUndefined();
});

test('Delete removes a widget for good, and the others stay where they were', () => {
  render(<DesktopWidgets column={false} />);
  fireEvent.keyDown(screen.getByRole('region', { name: 'Clock' }), { key: 'Delete' });
  expect(world.saved).toEqual([{ key: 'firstload', widget: 'system-load', size: 'small', at: { from: 'right', x: 12, y: 202 } }]);
  expect(spots()).toEqual([['1088px', '202px']]);
  fireEvent.keyDown(screen.getByRole('region', { name: 'system-load' }), { key: 'Delete' });
  expect(world.saved).toEqual([]);
  expect(texts()).toEqual([]);
});

test('the arrow keys move a widget, never onto another one', () => {
  world.saved = [
    { key: 'aaaaaaaa', widget: 'clock', size: 'small', at: { from: 'left', x: 100, y: 0 } },
    { key: 'bbbbbbbb', widget: 'disks', size: 'medium', at: { from: 'left', x: 300, y: 0 } },
  ];
  render(<DesktopWidgets column={false} />);
  const clock = screen.getByRole('region', { name: 'Clock' });
  fireEvent.keyDown(clock, { key: 'ArrowDown' });
  expect(spots()[0]).toEqual(['100px', '10px']);
  for (let step = 0; step < 3; step += 1) fireEvent.keyDown(clock, { key: 'ArrowRight' });
  const [{ at } = { at: undefined }] = world.saved ?? [];
  expect((at?.x ?? 0) + 180).toBeLessThanOrEqual(300);
});

test('a column on a phone has no places, and only Delete works there', () => {
  render(<DesktopWidgets column />);
  expect(spots()).toEqual([
    ['', ''],
    ['', ''],
  ]);
  fireEvent.keyDown(screen.getByRole('region', { name: 'Clock' }), { key: 'ArrowLeft' });
  expect(world.saved).toBeUndefined();
  fireEvent.keyDown(screen.getByRole('region', { name: 'Clock' }), { key: 'Delete' });
  expect(world.saved).toEqual([{ key: 'firstload', widget: 'system-load', size: 'small' }]);
});

test('widgets that break leave the desktop around them alone', () => {
  world.broken = true;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(
    <>
      <button type="button">Start</button>
      <DesktopWidgets column={false} />
    </>,
  );
  expect(screen.getByRole('button', { name: 'Start' })).toBeInTheDocument();
});

test('the menu of a widget offers only its own sizes, and refreshes what comes from the server', () => {
  world.saved = [{ key: 'bbbbbbbb', widget: 'disks', size: 'medium' }];
  const { result } = renderHook(() => useWidgetMenu('bbbbbbbb'));
  expect(result.current).toMatchObject({ title: 'Disks', sizes: 2 });
  expect(result.current.run({ action: 'size-widget', target: 'small' })).toBeUndefined();
  expect(result.current.ticked({ action: 'size-widget', target: 'medium' })).toBe(true);
  result.current.run({ action: 'refresh-widget' })?.();
  expect(world.refresh).toHaveBeenCalledOnce();
  act(() => result.current.run({ action: 'size-widget', target: 'large' })?.());
  expect(world.saved).toEqual([{ key: 'bbbbbbbb', widget: 'disks', size: 'large' }]);
  act(() => result.current.run({ action: 'remove-widget' })?.());
  expect(world.saved).toEqual([]);
});

test('Add widget shows those of Home first, and a click puts a copy on the desktop', () => {
  world.home = [{ key: 'k', widget: 'disks', size: 'large' }];
  world.only = { k: 'Films' };
  world.saved = [];
  const close = vi.fn();
  render(<AddWidgetDialog close={close} />);
  expect(screen.getAllByRole('heading', { level: 3 }).map(({ textContent }) => textContent)).toEqual(['On Home', 'More']);
  expect(screen.getAllByRole('button', { name: /^Add / }).map((one) => one.getAttribute('aria-label'))).toEqual(['Add Disks: Films', 'Add Clock']);
  fireEvent.click(screen.getByRole('button', { name: 'Add Disks: Films' }));
  expect(close).toHaveBeenCalledOnce();
  expect(world.saved).toEqual([{ key: expect.stringMatching(/^[a-z0-9]{8,32}$/), widget: 'disks', size: 'medium', only: 'Films' }]);
});

test('a full desktop says so instead of adding one more', () => {
  world.saved = Array.from({ length: 24 }, (_none, at) => ({ key: `widget${at + 10}`, widget: 'clock', size: 'small' as const }));
  render(<AddWidgetDialog close={() => undefined} />);
  expect(screen.getByText('There is room for 24 widgets. Remove one first.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add Clock' })).toBeDisabled();
});
