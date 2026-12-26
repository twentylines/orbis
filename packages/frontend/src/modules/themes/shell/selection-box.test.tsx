import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ViewNode } from '@runtipi/common/schemas/template-view';
import { DesktopIcon } from './desktop-icon';
import type { DesktopIconsHere } from './desktop-icons-here';
import { createIconSelection } from './icon-selection';
import { SelectionBox } from './selection-box';
import type { Part } from './shell-parts';

const said = { open: vi.fn(), remove: vi.fn(), drop: vi.fn() };
const ids = ['page:home', 'app:films:s', 'app:maps:s', 'link:4'];
const icons = {
  movable: true,
  scrolls: false,
  hovered: false,
  hover: () => undefined,
  rows: () => [],
  styleOf: () => undefined,
  drop: said.drop,
  remove: said.remove,
} as unknown as DesktopIconsHere;
const nodeOf = (id: string) =>
  ({ key: id, type: 'part', name: 'desktop.icon', classes: [], children: [], row: { id, title: id } }) as unknown as Part & ViewNode;
const at = (index: number) => ({ left: 10, right: 80, top: 10 + index * 80, bottom: 80 + index * 80 });
let selection = createIconSelection();
const Desk = ({ twice = true }) => (
  <div part="desktop" data-testid="desk">
    <div className="theme-shell">
      <div part="desktop.icons">
        {ids.map((id) => (
          <DesktopIcon key={id} node={nodeOf(id)} twice={twice} open={() => said.open(id)} icons={icons} selection={selection}>
            <span part="desktop.icon.label">{id}</span>
          </DesktopIcon>
        ))}
      </div>
      <section data-desk-widget="clock" data-testid="widget" />
      <SelectionBox selection={selection} remove={said.remove} />
    </div>
    <div part="window" data-window="page:apps" data-testid="window">
      <button type="button">Inside</button>
    </div>
  </div>
);
const icon = (id: string) => document.querySelector(`[data-icon="${id}"]`) as HTMLElement;
const chosen = () => ids.filter((id) => icon(id).getAttribute('aria-pressed') === 'true');
const box = () => document.querySelector<HTMLElement>('[part="desktop.selection"]') as HTMLElement;
const desk = () => screen.getByTestId('desk');
const down = (x: number, y: number, more = {}) => fireEvent.pointerDown(desk(), { button: 0, isPrimary: true, clientX: x, clientY: y, ...more });
const move = (x: number, y: number) => fireEvent.pointerMove(window, { clientX: x, clientY: y });
const up = (x: number, y: number) => fireEvent.pointerUp(window, { clientX: x, clientY: y });
const click = (id: string, more = {}) => {
  fireEvent.pointerDown(icon(id), { button: 0, isPrimary: true, clientX: 20, clientY: 20, ...more });
  fireEvent.pointerUp(window, { clientX: 20, clientY: 20 });
  fireEvent.click(icon(id), { detail: 1, ...more });
};

beforeEach(() => {
  document.elementFromPoint = () => null;
  vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
  selection = createIconSelection();
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: () => undefined,
    hasPointerCapture: () => false,
    releasePointerCapture: () => undefined,
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const index = ids.indexOf(this.closest<HTMLElement>('[data-pick]')?.dataset.pick ?? '');
    const edges = index < 0 ? { left: 0, top: 0, right: 1000, bottom: 700 } : at(index);
    return { ...edges, width: edges.right - edges.left, height: edges.bottom - edges.top } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('a box chooses what it touches while it moves, and is gone when it is let go', () => {
  render(<Desk />);
  down(300, 200);
  expect(box().hidden).toBe(true);
  move(60, 100);
  expect(box().hidden).toBe(false);
  expect(box().style).toMatchObject({ left: '60px', top: '100px', width: '240px', height: '100px' });
  expect(chosen()).toEqual(['app:films:s', 'app:maps:s']);
  move(60, 60);
  expect(chosen()).toEqual(['page:home', 'app:films:s', 'app:maps:s']);
  move(-40, -90);
  expect(box().style).toMatchObject({ left: '0px', top: '0px' });
  move(60, 180);
  expect(chosen()).toEqual(['app:maps:s']);
  up(60, 180);
  expect(box().hidden).toBe(true);
  expect(chosen()).toEqual(['app:maps:s']);
  expect(screen.getByRole('status').textContent).toBe('app:maps:s selected');
  down(500, 500);
  up(500, 500);
  expect(chosen()).toEqual([]);
});

test('with Ctrl a box turns the choice round, with Shift it adds', () => {
  render(<Desk />);
  click('page:home');
  down(300, 160, { ctrlKey: true });
  move(60, 60);
  expect(chosen()).toEqual(['app:films:s']);
  up(60, 60);
  down(300, 330, { shiftKey: true });
  move(60, 260);
  up(60, 260);
  expect(chosen()).toEqual(['app:films:s', 'link:4']);
  expect(screen.getByRole('status').textContent).toBe('2 icons selected');
});

test.each([
  ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
  ['a cancelled pointer', () => fireEvent.pointerCancel(window)],
  ['another window', () => fireEvent.blur(window)],
])('%s ends the box and leaves the choice as it was', (_name, end) => {
  render(<Desk />);
  click('link:4');
  down(300, 200, { shiftKey: true });
  move(60, 60);
  expect(chosen()).toHaveLength(4);
  end();
  expect(box().hidden).toBe(true);
  expect(chosen()).toEqual(['link:4']);
  move(60, 100);
  expect(chosen()).toEqual(['link:4']);
});

test('nothing else starts a box, and a theme that goes away takes it along', () => {
  const view = render(<Desk />);
  const from = (element: Element, more = {}) => {
    fireEvent.pointerDown(element, { button: 0, isPrimary: true, clientX: 300, clientY: 200, ...more });
    move(60, 60);
    const shown = !box().hidden;
    up(60, 60);
    return shown;
  };
  for (const other of [screen.getByTestId('widget'), screen.getByTestId('window'), icon('page:home')]) expect(from(other)).toBe(false);
  expect(from(desk(), { pointerType: 'touch' })).toBe(false);
  expect(from(desk(), { button: 2 })).toBe(false);
  expect(from(desk())).toBe(true);
  down(300, 200);
  move(60, 60);
  view.unmount();
  expect(() => move(90, 90)).not.toThrow();
});

test('a click chooses one, Ctrl and Shift take more, and a click on one of several leaves only that one', () => {
  render(<Desk />);
  click('page:home');
  click('app:maps:s', { ctrlKey: true });
  click('link:4', { shiftKey: true });
  expect(chosen()).toEqual(['page:home', 'app:maps:s', 'link:4']);
  click('app:maps:s', { ctrlKey: true });
  expect(chosen()).toEqual(['page:home', 'link:4']);
  click('link:4', { shiftKey: true });
  expect(chosen()).toEqual(['page:home', 'link:4']);
  click('link:4');
  expect(chosen()).toEqual(['link:4']);
  expect(said.open).not.toHaveBeenCalled();
  fireEvent.doubleClick(icon('link:4'));
  expect(said.open).toHaveBeenCalledWith('link:4');
});

test('where one click opens, the modifiers still choose', () => {
  render(<Desk twice={false} />);
  click('page:home', { ctrlKey: true });
  click('link:4', { ctrlKey: true });
  expect(chosen()).toEqual(['page:home', 'link:4']);
  expect(said.open).not.toHaveBeenCalled();
  click('app:maps:s');
  expect(chosen()).toEqual([]);
  expect(said.open).toHaveBeenCalledWith('app:maps:s');
});

test('carrying one of several takes all of them, and one that was not chosen goes alone', () => {
  render(<Desk />);
  document.elementFromPoint = () => desk();
  click('app:films:s');
  click('link:4', { ctrlKey: true });
  const carry = (id: string) => {
    fireEvent.pointerDown(icon(id), { button: 0, isPrimary: true, clientX: 20, clientY: 20 });
    move(420, 120);
    const copies = document.querySelectorAll('.shell-dragged').length;
    up(420, 120);
    fireEvent.click(icon(id), { detail: 1 });
    return copies;
  };
  expect(carry('link:4')).toBe(2);
  expect(said.drop).toHaveBeenLastCalledWith(['link:4', 'app:films:s'], expect.objectContaining({ x: expect.any(Number) }));
  expect(chosen()).toEqual(['app:films:s', 'link:4']);
  expect(document.querySelector('.shell-dragged')).toBeNull();
  expect(carry('page:home')).toBe(1);
  expect(chosen()).toEqual(['page:home']);
});

test('the keyboard chooses all, moves on, opens and deletes what is chosen', () => {
  render(<Desk />);
  fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true });
  expect(chosen()).toEqual([]);
  down(500, 500);
  up(500, 500);
  expect(fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true })).toBe(false);
  expect(chosen()).toEqual(ids);
  act(() => icon('page:home').focus());
  fireEvent.keyDown(icon('page:home'), { key: 'ArrowDown' });
  expect(chosen()).toEqual(['app:films:s']);
  expect(document.activeElement).toBe(icon('app:films:s'));
  fireEvent.keyDown(icon('app:films:s'), { key: 'ArrowDown', shiftKey: true });
  expect(chosen()).toEqual(['app:films:s', 'app:maps:s']);
  fireEvent.keyDown(icon('app:maps:s'), { key: 'Enter' });
  expect(said.open.mock.calls).toEqual([['app:films:s'], ['app:maps:s']]);
  fireEvent.keyDown(icon('app:maps:s'), { key: 'Delete' });
  expect(said.remove).toHaveBeenCalledWith(['app:films:s', 'app:maps:s']);
  act(() => screen.getByRole('button', { name: 'Inside' }).focus());
  expect(chosen()).toEqual([]);
  expect(fireEvent.keyDown(screen.getByRole('button', { name: 'Inside' }), { key: 'a', ctrlKey: true })).toBe(true);
});
