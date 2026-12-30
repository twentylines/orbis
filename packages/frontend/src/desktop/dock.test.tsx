import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { DockBack, DockContent, DockGlass, DockMain, DockScrollReveal } from './dock';
import { createDockMotion } from './dock-motion';
import { dockAtRest } from './dock-stage';

test('resizing the hidden page controls during a fold does not finish the spring', () => {
  const links = (
    <span className="desktop-dock-item">
      <DockContent icon={null} label="Apps" />
    </span>
  );
  const view = render(
    <MemoryRouter>
      <nav className="desktop-dock">
        <DockGlass />
        <DockBack />
        <DockMain
          action={{ action: null, count: 0, asks: false, ask: vi.fn() }}
          links={links}
          inert={false}
          sections={null}
          open={false}
          onChoose={vi.fn()}
        />
        <DockScrollReveal collapsed={false} canScrollToTop={false} expand={vi.fn()} scrollToTop={vi.fn()} />
      </nav>
    </MemoryRouter>,
  );
  const dock = view.getByRole('navigation');
  const ring = dock.querySelector<SVGElement>('.desktop-dock-scroll-ring');
  const fold = () => Number(ring?.style.getPropertyValue('--orbis-dock-fold'));
  let resize = () => {};
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private run: () => void) {}
      observe(node: Element) {
        if (node.matches('.desktop-dock-tools')) resize = this.run;
      }
      disconnect() {}
    },
  );
  const motion = createDockMotion(dock, { onHot: vi.fn(), expand: vi.fn(), onSections: vi.fn() });
  try {
    motion.start({ ...dockAtRest, selected: 0 });
    motion.update({ ...dockAtRest, selected: 0, collapsed: true });
    vi.advanceTimersByTime(16);
    const first = fold();
    expect(first).toBeGreaterThan(0);
    resize();
    vi.advanceTimersByTime(16);
    expect(fold()).toBeGreaterThan(first);
    expect(fold()).toBeLessThan(1);
    vi.advanceTimersByTime(1000);
    expect(fold()).toBe(1);
  } finally {
    motion.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test('returning to the top transfers focus to the compact menu without opening it', () => {
  const expand = vi.fn();
  const menu = (scrolled: boolean) => (
    <nav className="desktop-dock" data-scroll-collapsed="">
      <DockScrollReveal collapsed canScrollToTop={scrolled} expand={expand} scrollToTop={vi.fn()} />
    </nav>
  );
  const view = render(menu(true));
  view.getByRole('button', { name: 'Scroll to top' }).focus();
  view.rerender(menu(false));
  const reveal = view.getByRole('button', { name: 'Show navigation' });
  expect(document.activeElement).toBe(reveal);
  expect(expand).not.toHaveBeenCalled();
  reveal.blur();
  reveal.focus();
  expect(expand).toHaveBeenCalledTimes(1);
});
