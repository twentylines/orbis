import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { DockTools, DockToolSlot, useDockInUse } from './dock-tools';

const Bar = () => (
  <nav data-used={useDockInUse()}>
    <DockToolSlot />
  </nav>
);
const tools = (
  <DockTools aside={(controls) => <footer>{controls}</footer>}>
    <button type="button">Done</button>
  </DockTools>
);
const place = () => screen.getByText('Done').closest('nav, footer');

afterEach(cleanup);

test('the bar carries the controls of a page and is free again afterwards', () => {
  const { rerender } = render(<Bar />);
  const bar = screen.getByRole('navigation');
  expect(bar.dataset.used).toBe('false');
  rerender(
    <>
      <Bar />
      {tools}
    </>,
  );
  const now = screen.getByRole('navigation');
  expect(place()).toBe(now);
  expect(now.dataset.used).toBe('true');
  rerender(<Bar />);
  expect(screen.queryByText('Done')).toBeNull();
  expect(screen.getByRole('navigation').dataset.used).toBe('false');
});

test('without a bar the controls stand beside the page', () => {
  render(tools);
  expect(place()?.tagName).toBe('FOOTER');
});
