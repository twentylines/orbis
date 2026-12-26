import { useEffect } from 'react';
import { useStartupComplete } from '@/components/startup/startup-boundary';

export function useIdlePreload(preload: () => void, enabled = true) {
  const startupComplete = useStartupComplete();
  useEffect(() => {
    if (!enabled) return;
    const early = () => preload();
    const options = { capture: true, once: true, passive: true };
    window.addEventListener('pointerdown', early, options);
    window.addEventListener('keydown', early, options);
    return () => {
      window.removeEventListener('pointerdown', early, options);
      window.removeEventListener('keydown', early, options);
    };
  }, [enabled, preload]);
  useEffect(() => {
    if (!startupComplete || !enabled) return;
    const browser = window as typeof window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (browser.requestIdleCallback) {
      const id = browser.requestIdleCallback(() => preload(), { timeout: 1500 });
      return () => browser.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(() => preload(), 500);
    return () => window.clearTimeout(id);
  }, [startupComplete, enabled, preload]);
}
