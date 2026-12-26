import { useEffect, useSyncExternalStore } from 'react';
import { topWindow } from '@/desktop/window-stack';

let wanting: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const publish = (next: ReadonlySet<string>) => {
  wanting = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Something happened in a window nobody looks at. Its button in the bar says so until somebody does. */
export function callFor(id: string) {
  if (topWindow() !== id && !wanting.has(id)) publish(new Set([...wanting, id]));
}
export function useCalls(top: string | null) {
  useEffect(() => {
    if (top && wanting.has(top)) publish(new Set([...wanting].filter((id) => id !== top)));
  }, [top]);
  return useSyncExternalStore(subscribe, () => wanting);
}
