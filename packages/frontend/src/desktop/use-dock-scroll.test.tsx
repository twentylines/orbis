import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { dockCollapseForMonitorChart } from './dock-scroll-state';
import { useDockScroll } from './use-dock-scroll';

vi.mock('./window-viewport', () => ({ useDesktopWindows: () => true }));

function Desktop({ route }: { route: string }) {
  const ref = useRef<HTMLElement>(null);
  const dock = useDockScroll(ref, route, true, 'auto');
  return (
    <>
      <nav ref={ref} data-compact={dock.collapsed}>
        <button type="button" className="desktop-dock-reveal" onClick={dock.expand}>
          Show
        </button>
        <button type="button" className="desktop-dock-main">
          Monitor
        </button>
      </nav>
      <main id="desktop-content" />
    </>
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('auto-hide lets the user navigate again until the idle timer expires', () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  const view = render(<Desktop route="/dashboard" />);
  const dock = view.getByRole('navigation');
  expect(dock.dataset.compact).toBe('true');
  fireEvent.click(view.getByText('Show'));
  act(() => vi.advanceTimersByTime(2000));
  fireEvent.click(view.getByText('Monitor'));
  view.rerender(<Desktop route="/monitor" />);
  fireEvent(window, new CustomEvent(dockCollapseForMonitorChart, { detail: '/monitor?cpu' }));
  act(() => vi.advanceTimersByTime(2499));
  expect(dock.dataset.compact).toBe('false');
  act(() => vi.advanceTimersByTime(1));
  expect(dock.dataset.compact).toBe('true');
});
