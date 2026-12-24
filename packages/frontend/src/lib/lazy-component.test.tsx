import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Component, Suspense, type ReactNode } from 'react';
import { createLazy } from './lazy-component';

class Catcher extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? <div>caught</div> : this.props.children;
  }
}

describe('createLazy', () => {
  it('renders synchronously with no fallback once preloaded', async () => {
    const entry = createLazy(
      () => Promise.resolve({ Box: ({ label }: { label: string }) => <div>{label}</div> }),
      (module) => module.Box,
    );
    await entry.preload();
    const Box = entry.Component;
    render(
      <Suspense fallback={<div>loading</div>}>
        <Box label="ready" />
      </Suspense>,
    );
    expect(screen.getByText('ready')).toBeInTheDocument();
    expect(screen.queryByText('loading')).toBeNull();
  });

  it('dispatches vite:preloadError on chunk failure and surfaces the error when not retried', async () => {
    const spy = vi.fn();
    window.addEventListener('vite:preloadError', spy);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const entry = createLazy(
        () => Promise.reject(new Error('ChunkLoadError')),
        (module: { default: () => null }) => module.default,
      );
      const Broken = entry.Component;
      render(
        <Catcher>
          <Suspense fallback={<div>loading</div>}>
            <Broken />
          </Suspense>
        </Catcher>,
      );
      expect(await screen.findByText('caught')).toBeInTheDocument();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
      window.removeEventListener('vite:preloadError', spy);
    }
  });
});
