import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DockBack } from './dock';
import { useDockBack, useDockBackHost } from './dock-back';

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Bar() {
  const nav = useRef<HTMLElement>(null);
  useDockBackHost(nav, true);
  return (
    <nav ref={nav} className="desktop-dock">
      <DockBack />
    </nav>
  );
}
function Page({ back }: { back: () => void }) {
  const docked = useDockBack('All settings', back);
  return docked ? null : <button type="button">In page</button>;
}
const width = (value: number) => vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(value);

test('a phone hands Back to the menu bar and takes it back when the page closes', async () => {
  width(390);
  const back = vi.fn();
  const view = render(
    <>
      <Page back={back} />
      <Bar />
    </>,
  );
  expect(view.queryByText('In page')).toBeNull();
  fireEvent.click(view.getByRole('button', { name: 'All settings' }));
  expect(back).toHaveBeenCalledTimes(1);
  await act(async () => view.rerender(<Bar />));
  expect(view.queryByRole('button', { name: 'All settings' })).toBeNull();
});

test('pages keep their own button on wide windows and without a menu bar', () => {
  width(1280);
  const wide = render(
    <>
      <Page back={vi.fn()} />
      <Bar />
    </>,
  );
  expect(wide.getByText('In page')).toBeTruthy();
  wide.unmount();
  width(390);
  expect(render(<Page back={vi.fn()} />).getByText('In page')).toBeTruthy();
});
