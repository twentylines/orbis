import { fireEvent, render } from '@testing-library/react';
import { useRef, useState } from 'react';
import { expect, test } from 'vitest';
import { usePreparedReview } from './use-prepared-review';

function Review({ ready }: { ready: boolean }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const visible = usePreparedReview(open, ready, anchor, () => setOpen(false));
  return (
    <>
      <button type="button" ref={anchor} onClick={() => setOpen(true)}>
        Review
      </button>
      {visible ? <section aria-label="Confirmation">Loaded details</section> : null}
    </>
  );
}

test('the first frame has details and background refresh keeps the same panel', () => {
  const view = render(<Review ready={false} />);
  const trigger = view.getByRole('button');
  fireEvent.click(trigger);
  expect(trigger.getAttribute('aria-busy')).toBe('true');
  expect(view.queryByRole('region')).toBeNull();
  view.rerender(<Review ready />);
  const panel = view.getByRole('region');
  expect(panel.textContent).toBe('Loaded details');
  expect(trigger.hasAttribute('aria-busy')).toBe(false);
  view.rerender(<Review ready={false} />);
  expect(view.getByRole('region')).toBe(panel);
});

test.each(['escape', 'outside', 'focus'])('a late response never reopens a review after %s', (action) => {
  const view = render(<Review ready={false} />);
  const trigger = view.getByRole('button');
  fireEvent.click(trigger);
  if (action === 'escape') fireEvent.keyDown(document, { key: 'Escape' });
  else if (action === 'focus') fireEvent.focusIn(document.body);
  else fireEvent.pointerDown(document.body);
  expect(trigger.hasAttribute('aria-busy')).toBe(false);
  view.rerender(<Review ready />);
  expect(view.queryByRole('region')).toBeNull();
});
