import { render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { DockScrollReveal } from './dock-scroll-reveal';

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
