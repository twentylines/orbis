import { expect, it, vi } from 'vitest';
import { preloadAppLogos } from './app-logo';

it('warms speculative logos 6 at a time while letting auto preloads preempt and replacing stale low batches', async () => {
  const started: Array<{ src: string; onload: () => void }> = [];
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      onload = () => {};
      constructor() {
        started.push(this);
      }
    },
  );
  try {
    const catalogue = Array.from({ length: 20 }, (_, index) => `product-${index}:store`);
    preloadAppLogos(catalogue, 'low');
    expect(started).toHaveLength(6);

    preloadAppLogos(['pinned:store']);
    started[0]?.onload();
    await Promise.resolve();
    expect(started).toHaveLength(7);
    expect(started[6]?.src).toContain('pinned%3Astore');

    preloadAppLogos(['current-a:store', 'current-b:store'], 'low');
    for (const image of started.slice(1)) image.onload();
    await Promise.resolve();
    expect(started.slice(7).map((image) => image.src)).toEqual([
      '/api/marketplace/apps/current-a%3Astore/image',
      '/api/marketplace/apps/current-b%3Astore/image',
    ]);
    for (const image of started.slice(7)) image.onload();
    await Promise.resolve();
  } finally {
    vi.unstubAllGlobals();
  }
});
