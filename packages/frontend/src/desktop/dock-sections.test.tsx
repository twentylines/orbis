import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DockMain } from './dock';
import { useDockBackHost } from './dock-back';
import { useDockSectionMenu, useDockSections } from './dock-sections';

const windowWidth = (value: number) => vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(value);
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  windowWidth(390);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Bar({ path = '/updates', collapsed = false }: { path?: string; collapsed?: boolean }) {
  const nav = useRef<HTMLElement>(null);
  useDockBackHost(nav, true);
  const { sections, open, setOpen } = useDockSectionMenu(nav, path, collapsed);
  return (
    <nav ref={nav}>
      <DockMain
        inert={collapsed}
        links={
          <button type="button" className="desktop-dock-item" aria-expanded={sections ? open : undefined} onClick={() => setOpen(!open, true)}>
            Page
          </button>
        }
        action={{ action: null, count: 0, asks: false, ask: vi.fn() }}
        sections={sections}
        open={open}
        onChoose={() => setOpen(false)}
      />
    </nav>
  );
}
function Page({ choose }: { choose: (id: string) => void }) {
  useDockSections({
    path: '/updates',
    label: 'Updates',
    items: [
      { id: 'system', label: 'System' },
      { id: 'apps', label: 'Applications' },
    ],
    current: 'system',
    choose,
  });
  return <p>Content</p>;
}
const view = (choose = vi.fn(), path?: string, collapsed = false) => (
  <MemoryRouter>
    <Page choose={choose} />
    <Bar path={path} collapsed={collapsed} />
  </MemoryRouter>
);
const expanded = () => document.querySelector('.desktop-dock-item')?.getAttribute('aria-expanded');

test('a page lends its sections to the bar, and choosing one closes them', () => {
  const choose = vi.fn();
  const screen = render(view(choose));
  fireEvent.click(screen.getByText('Page'));
  expect(expanded()).toBe('true');
  expect(document.activeElement).toBe(screen.getByText('System'));
  fireEvent.click(screen.getByText('Applications'));
  expect(choose).toHaveBeenCalledWith('apps');
  expect(expanded()).toBe('false');
});

test('Escape, a tap outside, scrolling and folding away all close them', () => {
  const screen = render(view());
  const escaped = vi.fn();
  window.addEventListener('keydown', escaped);
  for (const close of [
    () => fireEvent.keyDown(document.body, { key: 'Escape' }),
    () => fireEvent.pointerDown(screen.getByText('Content')),
    () => fireEvent.wheel(screen.getByText('Content')),
    () => screen.rerender(view(vi.fn(), undefined, true)),
  ]) {
    fireEvent.click(screen.getByText('Page'));
    expect(expanded()).toBe('true');
    close();
    expect(expanded()).toBe('false');
  }
  expect(escaped).not.toHaveBeenCalled();
  window.removeEventListener('keydown', escaped);
});

test('wide windows keep the sections on the page alone', () => {
  windowWidth(1280);
  render(view());
  expect(expanded()).toBeNull();
});

test('another page never shows them', async () => {
  const screen = render(view(vi.fn(), '/monitor'));
  expect(expanded()).toBeNull();
  screen.rerender(view());
  expect(expanded()).toBe('false');
  await act(async () =>
    screen.rerender(
      <MemoryRouter>
        <Bar />
      </MemoryRouter>,
    ),
  );
  expect(expanded()).toBeNull();
});

test('a passing mouse closes the sections unless the keyboard is using them', () => {
  vi.useFakeTimers();
  try {
    const screen = render(view());
    const pass = () => {
      fireEvent.pointerLeave(document.querySelector('nav') as HTMLElement, { pointerType: 'mouse' });
      act(() => vi.advanceTimersByTime(1000));
    };
    fireEvent.click(screen.getByText('Page'));
    pass();
    expect(expanded()).toBe('true');
    screen.getByText('Page').focus();
    pass();
    expect(expanded()).toBe('false');
  } finally {
    vi.useRealTimers();
  }
});
