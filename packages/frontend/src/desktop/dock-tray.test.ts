import { afterEach, expect, test, vi } from 'vitest';
import { createDockTray, dockTraySlot } from './dock-tray';

const slotAt = (index: number) => new DOMRect(1000 + index * 48, 930, 40, 40);
const icon = (urn: string) => {
  const item = document.createElement('li');
  item.className = 'app-tray-item';
  item.innerHTML = `<button data-minimized-app="${urn}" data-flying="true"></button>`;
  return item;
};
const dockWith = (...urns: string[]) => {
  const dock = document.createElement('nav');
  dock.className = 'desktop-dock';
  dock.append(...urns.map(icon));
  document.body.append(dock);
  return dock;
};
const button = (dock: HTMLElement, urn: string) => dock.querySelector(`[data-minimized-app="${urn}"]`) as HTMLElement;
afterEach(() => {
  document.body.replaceChildren();
});

test('a window flies to the place its icon will take, also when the menu bar has not seen the icon yet', () => {
  const dock = dockWith('films');
  const changed = vi.fn(() => tray.sync());
  const tray = createDockTray(dock, slotAt, changed);
  tray.sync();
  expect(dockTraySlot(button(dock, 'films'))).toMatchObject({ x: 1000, y: 930 });
  expect(changed).not.toHaveBeenCalled();
  dock.append(icon('photos'));
  expect(dockTraySlot(button(dock, 'photos'))).toMatchObject({ x: 1048, y: 930 });
  expect(changed).toHaveBeenCalledTimes(1);
  tray.dispose();
});

test('a button outside of the menu bar, as in the taskbar of a theme, has only the place it stands at', () => {
  const dock = dockWith();
  const tray = createDockTray(dock, slotAt, () => tray.sync());
  const task = document.createElement('button');
  dock.append(task);
  expect(dockTraySlot(task)).toBeUndefined();
  document.body.append(task);
  expect(dockTraySlot(task)).toBeUndefined();
  tray.dispose();
});
