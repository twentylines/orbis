import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { MotionPreferences } from './motion-preferences';
import { useWorkspaceSortable } from './workspace-sortable';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function List() {
  const [items, setItems] = useState(['first', 'second', 'third']);
  const sort = useWorkspaceSortable(items, setItems, true);
  return sort.order.map((id) => (
    <div key={id} data-testid={id} {...sort.itemProps(id)}>
      <button type="button" {...sort.gripProps(id, id)}>
        {id}
      </button>
    </div>
  ));
}
const view = (reduced: boolean) => (
  <MotionPreferences reduced={reduced}>
    <List />
  </MotionPreferences>
);

test('reduced motion in Orbis stops rearranging from moving anything', async () => {
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }));
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, [...(this.parentElement?.children ?? [])].indexOf(this) * 100, 100, 100);
  });
  const press = (key: string) => act(async () => void fireEvent.keyDown(screen.getByText('first'), { key }));
  const screen = render(view(false));
  await press(' ');
  await press('ArrowDown');
  expect(animate).toHaveBeenCalled();
  cancel.mockClear();
  screen.rerender(view(true));
  expect(cancel).toHaveBeenCalled();
  animate.mockClear();
  await press('ArrowDown');
  expect(animate).not.toHaveBeenCalled();
  Reflect.deleteProperty(HTMLElement.prototype, 'animate');
});
