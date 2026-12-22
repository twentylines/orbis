import { render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { StartupSurface } from './startup-surface';
import { beginResetStartup, completeResetStartup } from './reset-startup';

const originalResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  completeResetStartup();
  globalThis.ResizeObserver = originalResizeObserver;
});

test('reset screen omits Preparing reset and places active step text under the progress bar', () => {
  beginResetStartup('accepted');
  const { container, rerender } = render(<StartupSurface />);
  const scan = container.querySelector('.orbis-startup-scan');
  const step = container.querySelector('output.orbis-reset-step');
  expect(scan).not.toBeNull();
  expect(step).not.toBeNull();
  expect(step?.textContent).toBe('');
  expect(container.textContent).not.toContain('Preparing reset');
  expect(Boolean(scan && step && scan.compareDocumentPosition(step) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

  rerender(<StartupSurface resetLabel="Removing managed apps and data" />);
  expect(container.querySelector('output.orbis-reset-step')?.textContent).toBe('Removing managed apps and data');
});
