import { render } from '@testing-library/react';
import { createRef } from 'react';
import { expect, test, vi } from 'vitest';
import { ContainerResourceFocus } from './container-resource-focus';

test('telemetry keeps a visible row anchored without following a control the user scrolled away from', () => {
  const fallback = createRef<HTMLHeadingElement>();
  const list = createRef<HTMLOListElement>();
  const panel = (value: number) => (
    <ContainerResourceFocus fallback={fallback} list={list}>
      <h2 ref={fallback}>Usage</h2>
      <ol ref={list}>
        <li>
          <button type="button">{value}</button>
        </li>
      </ol>
    </ContainerResourceFocus>
  );
  const view = render(panel(1));
  const control = view.getByRole('button');
  const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
  let top = window.innerHeight + 100;
  vi.spyOn(control, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top + Number(control.textContent) * 20, 120, 32));
  try {
    control.focus();
    view.rerender(panel(2));
    top = -200;
    view.rerender(panel(3));
    expect(scroll).not.toHaveBeenCalled();
    top = 100;
    view.rerender(panel(4));
    expect(scroll).toHaveBeenCalledWith({ top: 20, behavior: 'instant' });
  } finally {
    vi.restoreAllMocks();
  }
});
