import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useIdlePreload } from './idle-preload';

function Page({ preload, enabled }: { preload: () => void; enabled?: boolean }) {
  useIdlePreload(preload, enabled);
  return null;
}
afterEach(cleanup);

test('the first press fetches a later part, even while the page still starts', () => {
  const preload = vi.fn();
  render(<Page preload={preload} />);
  expect(preload).not.toHaveBeenCalled();
  fireEvent.pointerDown(window);
  expect(preload).toHaveBeenCalledTimes(1);
  fireEvent.pointerDown(window);
  expect(preload).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(window);
  expect(preload).toHaveBeenCalledTimes(2);
});

test('a part that is not wanted is never fetched', () => {
  const preload = vi.fn();
  const { unmount } = render(<Page preload={preload} enabled={false} />);
  fireEvent.pointerDown(window);
  unmount();
  fireEvent.keyDown(window);
  expect(preload).not.toHaveBeenCalled();
});
