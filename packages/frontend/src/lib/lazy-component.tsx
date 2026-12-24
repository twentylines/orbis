import { lazy, useState, type ComponentType } from 'react';

function retryStaleChunk() {
  if (typeof window === 'undefined' || typeof Event === 'undefined') return false;
  const event = new Event('vite:preloadError', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Mounts a dialog on its first opening and keeps it, so its closing animation still plays. */
export function useOpenedOnce(open: boolean) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}

export function createLazy<M, P>(loadModule: () => Promise<M>, pick: (module: M) => ComponentType<P>) {
  let resolved: ComponentType<P> | null = null;
  let pending: Promise<M> | null = null;
  const listeners = new Set<() => void>();

  const finish = (module: M) => {
    resolved = pick(module);
    for (const notify of listeners) notify();
    listeners.clear();
  };

  const start = (): Promise<M> => {
    if (pending) return pending;
    const promise = loadModule().then(
      (module) => {
        if (module !== undefined) finish(module);
        return module;
      },
      (error) => {
        if (pending === promise) pending = null;
        throw error;
      },
    );
    pending = promise;
    return promise;
  };

  const load = (): Promise<M> =>
    start().then(
      (module) => (module === undefined ? new Promise<M>(() => undefined) : module),
      (error) => {
        if (retryStaleChunk()) return new Promise<M>(() => undefined);
        throw error;
      },
    );

  const preload = (): Promise<void> => {
    if (resolved) return Promise.resolve();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve();
    return start().then(
      () => undefined,
      () => undefined,
    );
  };

  const subscribe = (listener: () => void) => {
    if (resolved) return () => undefined;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const Lazy = lazy(() => load().then((module) => ({ default: pick(module) as ComponentType<P & object> }))) as ComponentType<P>;

  function Component(props: P & React.JSX.IntrinsicAttributes) {
    const [Direct] = useState(() => resolved);
    if (Direct) return <Direct {...props} />;
    return <Lazy {...props} />;
  }

  return {
    Component,
    preload,
    getLoaded: () => resolved,
    subscribe,
  };
}
