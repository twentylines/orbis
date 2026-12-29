import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { pressedEntry } from './pressed';

const place = (element: HTMLElement, left: number, top: number, width: number, height: number) =>
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, top, width, height));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const page = (open: boolean) => (
  <>
    <button type="button" aria-controls="menu">
      More
    </button>
    <button type="button">Other</button>
    {open ? (
      <div role="menu" id="menu">
        <div role="menuitem" tabIndex={-1}>
          <span>Suspend</span>
        </div>
      </div>
    ) : null}
  </>
);
const menu = () => {
  const view = render(page(true));
  const more = view.getByRole('button', { name: 'More' });
  place(more, 400, 100, 32, 32);
  place(view.getByRole('menuitem'), 300, 180, 140, 30);
  return { view, more };
};

it('lets a question grow out of the entry of a menu that was pressed, and not out of the button of the menu', () => {
  const { view, more } = menu();
  fireEvent.click(view.getByText('Suspend'));
  expect(pressedEntry(more)).toMatchObject({ left: -100, top: 80, width: 140, height: 30 });
  view.rerender(page(false));
  expect(pressedEntry(more)).toMatchObject({ left: -100, top: 80 });
  expect(pressedEntry(view.getByRole('button', { name: 'Other' }))).toBeUndefined();
});

it('forgets the entry when something else is pressed or time has passed', () => {
  const { view, more } = menu();
  fireEvent.click(view.getByText('Suspend'));
  fireEvent.pointerDown(more);
  expect(pressedEntry(more)).toBeUndefined();
  fireEvent.click(view.getByText('Suspend'));
  const now = performance.now();
  vi.spyOn(performance, 'now').mockReturnValue(now + 2000);
  expect(pressedEntry(more)).toBeUndefined();
});
