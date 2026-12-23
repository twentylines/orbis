import { fireEvent, render } from '@testing-library/react';
import { useRef, useState } from 'react';
import { expect, test, vi } from 'vitest';
import { DockScrollReveal } from './dock';
import { useDockCorner } from './use-dock-corner';

function Corner({ closed = vi.fn() }: { closed?: () => void }) {
  const dock = useRef<HTMLElement>(null);
  const [collapsed, setCollapsed] = useState(true);
  const [collapse] = useState(() => () => {
    closed();
    setCollapsed(true);
  });
  useDockCorner(dock, !collapsed, collapse);
  return (
    <>
      <nav ref={dock} className="desktop-dock" data-scroll-collapsed={collapsed || undefined}>
        <div className="desktop-dock-main">
          <a className="desktop-dock-item" href="#apps" aria-current="page">
            Apps
          </a>
        </div>
        <DockScrollReveal
          collapsed={collapsed}
          canScrollToTop={false}
          expand={() => setCollapsed(false)}
          collapse={collapse}
          scrollToTop={vi.fn()}
          corner={<span />}
        />
      </nav>
      <p>Page</p>
    </>
  );
}

test('the corner button opens its menu by keyboard and takes focus back on Escape', () => {
  const view = render(<Corner />);
  const button = view.getByRole('button', { name: 'Show navigation' });
  button.focus();
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button, { detail: 0 });
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(view.getByText('Apps'));
  const page = vi.fn();
  document.addEventListener('keydown', page);
  fireEvent.keyDown(view.getByText('Apps'), { key: 'Escape' });
  document.removeEventListener('keydown', page);
  expect(page).not.toHaveBeenCalled();
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(button);
});

test('choosing a page or using the page behind closes the corner menu', () => {
  const view = render(<Corner />);
  const button = view.getByRole('button', { name: 'Show navigation' });
  const open = () => fireEvent.click(button, { detail: 1 });
  open();
  fireEvent.click(view.getByText('Apps'), { ctrlKey: true });
  expect(button.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(view.getByText('Apps'));
  expect(button.getAttribute('aria-expanded')).toBe('false');
  open();
  fireEvent.pointerDown(view.getByText('Page'));
  expect(button.getAttribute('aria-expanded')).toBe('false');
});
