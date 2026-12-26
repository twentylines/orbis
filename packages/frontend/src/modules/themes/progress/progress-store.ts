import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { TaskAction, TaskRecord } from '@runtipi/common/schemas/task-history';
import { useTasks } from '@/desktop/tasks';
import { dropWindow, raiseWindow, topWindow } from '@/desktop/window-stack';

/** Only what was begun in this tab gets a window. The rest shows in the tray and beside the app, as always. */
type Followed = { id: string; minimised: boolean };
export type ProgressWindow = Followed & { task: TaskRecord };

const mostOpen = 3;
const shown: readonly TaskAction[] = ['install', 'update', 'uninstall', 'backup', 'restore'];
export const progressStack = (id: string) => `task:${id}`;

let key: string | null = null;
let followed: readonly Followed[] = [];
const listeners = new Set<() => void>();
const publish = (next: readonly Followed[]) => {
  followed = next;
  try {
    if (key) sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Without session storage a reload only shows them in the tray.
  }
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const read = () => followed;

function readSaved(name: string): Followed[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(name) ?? '[]');
    return Array.isArray(saved)
      ? saved.filter((entry) => typeof entry?.id === 'string').map(({ id, minimised }) => ({ id, minimised: minimised === true }))
      : [];
  } catch {
    return [];
  }
}

/** A workspace with windows is there. Until the answer is called, operations of this tab get one. */
export function startProgressWindows(account: number | string) {
  key = `orbis-progress:${account}`;
  publish(readSaved(key));
  return () => {
    for (const { id } of followed) dropWindow(progressStack(id));
    key = null;
    publish([]);
  };
}

export function followTask(id: string) {
  if (!key || followed.some((entry) => entry.id === id)) return;
  publish([...followed, { id, minimised: followed.filter(({ minimised }) => !minimised).length >= mostOpen }]);
}
export function closeProgress(id: string) {
  dropWindow(progressStack(id));
  publish(followed.filter((entry) => entry.id !== id));
}
const place = (id: string, minimised: boolean) => {
  if (followed.some((entry) => entry.id === id && entry.minimised !== minimised))
    publish(followed.map((entry) => (entry.id === id ? { id, minimised } : entry)));
};
export function minimiseProgress(id: string) {
  place(id, true);
  dropWindow(progressStack(id));
}
export function showProgress(id: string) {
  place(id, false);
  raiseWindow(progressStack(id));
}
export const toggleProgress = (id: string) => (topWindow() === progressStack(id) ? minimiseProgress(id) : showProgress(id));

/** The windows with what the server says about their operation. One it does not list yet, or any more, has none. */
export function useProgressWindows(): readonly ProgressWindow[] {
  const all = useSyncExternalStore(subscribe, read, read);
  const tasks = useTasks(all.length > 0).data?.tasks;
  return useMemo(
    () =>
      all.flatMap((entry) => {
        const task = tasks?.find(({ id, action }) => id === entry.id && shown.includes(action));
        return task ? [{ ...entry, task }] : [];
      }),
    [all, tasks],
  );
}

/** A start or stop has no window, so it must not take the place of one. */
export function useOnlyShownProgress() {
  const all = useSyncExternalStore(subscribe, read, read);
  const tasks = useTasks(all.length > 0).data?.tasks;
  useEffect(() => {
    const kept = all.filter(({ id }) => !tasks?.some((task) => task.id === id && !shown.includes(task.action)));
    if (kept.length < all.length) publish(kept);
  }, [all, tasks]);
}

const open = new Map<string, TaskRecord>();
/** Called by a window that somebody can see. */
export function announceProgress(task: TaskRecord) {
  open.set(task.id, task);
  return () => {
    if (open.get(task.id) === task) open.delete(task.id);
  };
}
/** Whether a window already says how this ended, so that no message has to say it again. */
export const progressSays = (urn: string, action: string) => [...open.values()].some((task) => task.appUrn === urn && task.action === action);
