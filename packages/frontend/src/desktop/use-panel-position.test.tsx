import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { usePanelPosition } from './use-panel-position';

function DelayedPanel({ mounted }: { mounted: boolean }) {
  const { trigger, panel, position } = usePanelPosition(true);
  return (
    <>
      <div data-testid="bar">
        <button type="button" ref={trigger}>
          Tasks
        </button>
      </div>
      {mounted && (
        <div ref={panel} data-testid="panel" style={position.style}>
          <div data-testid="list" />
        </div>
      )}
    </>
  );
}

test('positions a late-mounted panel immediately and follows its trigger without measuring internal scrolls', () => {
  const observe = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = observe;
      disconnect() {}
    },
  );
  const width = vi.spyOn(HTMLDivElement.prototype, 'offsetWidth', 'get').mockReturnValue(300);
  try {
    const view = render(<DelayedPanel mounted={false} />);
    const trigger = view.getByRole('button');
    const bounds = vi.fn(() => new DOMRect(600, 30, 40, 36));
    trigger.getBoundingClientRect = bounds;
    view.rerender(<DelayedPanel mounted />);
    const panel = view.getByTestId('panel');
    expect(panel.style.left).toBe('470px');
    expect(panel.style.top).toBe('74px');
    expect(observe).toHaveBeenCalledWith(panel);
    bounds.mockClear();
    fireEvent.scroll(panel);
    fireEvent.scroll(view.getByTestId('list'));
    expect(bounds).not.toHaveBeenCalled();
    bounds.mockReturnValue(new DOMRect(500, 20, 40, 36));
    fireEvent.scroll(view.getByTestId('bar'));
    expect(panel.style.left).toBe('370px');
    expect(panel.style.top).toBe('64px');
  } finally {
    width.mockRestore();
    vi.unstubAllGlobals();
  }
});
