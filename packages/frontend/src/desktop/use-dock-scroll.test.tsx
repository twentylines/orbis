import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import { dockCollapseForMonitorChart } from './dock-scroll-state';
import { useDockScroll } from './use-dock-scroll';
import { useTabFocus } from './use-tab-focus';

vi.mock('./window-viewport', () => ({ useDesktopWindows: () => true }));

function Desktop({ route, mode = 'auto' }: { route: string; mode?: 'auto' | 'scroll' | 'corner' }) {
  useTabFocus();
  const ref = useRef<HTMLElement>(null);
  const dock = useDockScroll(ref, route, true, mode);
  return (
    <>
      <nav ref={ref} data-compact={dock.collapsed}>
        <button type="button" className="desktop-dock-reveal" onClick={dock.expand}>
          Show
        </button>
        <button type="button" onClick={dock.collapse}>
          Hide
        </button>
        <button type="button" className="desktop-dock-main">
          Monitor
        </button>
      </nav>
      <main id="desktop-content">
        <div className="desktop-window-content" data-testid="page" style={{ overflowY: 'auto' }}>
          <div className="desktop-release-history-list" data-testid="notes" style={{ overflowY: 'auto' }} />
        </div>
      </main>
    </>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('auto-hide lets the user navigate again until the idle timer expires', () => {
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

test('the corner menu opens on request, stays open and is closed only by its user', () => {
  const view = render(<Desktop route="/updates" mode="corner" />);
  const nav = view.getByRole('navigation');
  expect(nav.dataset.compact).toBe('true');
  fireEvent.click(view.getByText('Show'));
  act(() => vi.advanceTimersByTime(10_000));
  expect(nav.dataset.compact).toBe('false');
  fireEvent.click(view.getByText('Hide'));
  expect(nav.dataset.compact).toBe('true');
  const mouse = (target: Element, type: string) => fireEvent(target, new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
  mouse(view.getByText('Show'), 'pointermove');
  expect(nav.dataset.compact).toBe('true');
  mouse(nav, 'pointerleave');
  mouse(view.getByText('Show'), 'pointermove');
  expect(nav.dataset.compact).toBe('false');
  mouse(nav, 'pointerleave');
  act(() => vi.advanceTimersByTime(349));
  expect(nav.dataset.compact).toBe('false');
  act(() => vi.advanceTimersByTime(1));
  expect(nav.dataset.compact).toBe('true');
});

test('only page travel compacts and reopens the menu bar', () => {
  const view = render(<Desktop route="/updates" mode="scroll" />);
  const page = view.getByTestId('page');
  const notes = view.getByTestId('notes');
  const nav = view.getByRole('navigation');
  const scroll = (surface: HTMLElement, top: number) => {
    fireEvent.wheel(surface, { deltaY: top - surface.scrollTop });
    surface.scrollTop = top;
    fireEvent.scroll(surface);
    act(() => vi.advanceTimersByTime(36));
  };
  for (const el of [page, notes]) {
    Object.defineProperties(el, { clientHeight: { value: 320 }, scrollHeight: { value: 1400 } });
    scroll(el, 0);
  }
  scroll(notes, 180);
  expect(nav.dataset.compact).toBe('false');
  scroll(page, 180);
  expect(nav.dataset.compact).toBe('true');
  scroll(notes, 0);
  expect(nav.dataset.compact).toBe('true');
  scroll(page, 0);
  expect(nav.dataset.compact).toBe('false');
});

test('restoring a tab does not expand a compact dock, but keyboard navigation still does', () => {
  const view = render(<Desktop route="/dashboard" />);
  const nav = view.getByRole('navigation');
  const item = view.getByText('Monitor');
  fireEvent.pointerDown(item);
  act(() => item.focus());
  act(() => vi.advanceTimersByTime(2600));
  expect(nav.dataset.compact).toBe('true');
  fireEvent.focus(window);
  fireEvent.focusIn(item);
  fireEvent.resize(window);
  expect(nav.dataset.compact).toBe('true');
  fireEvent.keyDown(document, { key: 'Tab' });
  fireEvent.focusIn(item);
  expect(nav.dataset.compact).toBe('false');
});
