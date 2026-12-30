import type { HistoryDesk } from '../history/history-api';
import type { ClockRoom } from '@/desktop/bar-still';
import type { DesktopPreferences } from '@/desktop/preferences';

/** How one Home of the past has to be drawn. */
export type HomeJob = {
  id: string;
  /** The moment that holds how the desktop was arranged. */
  desk: string;
  key: string;
  /** The key without what only a clock or the list of recent operations tells apart. */
  layout: string;
  at: number;
  apps: string[];
  preferences: DesktopPreferences;
  widgets: HistoryDesk['widgets'] | null;
};

export type DrawnHome = { desktop: HTMLElement; layout: string; clock?: ClockRoom };

/** The drawn Homes of the past. Moments with the same arrangement share one. */
export class HomeShots {
  private readonly drawn = new Map<string, DrawnHome>();
  private readonly layouts = new Map<string, DrawnHome>();
  private readonly keys = new Map<string, string>();
  private readonly near = new Map<string, DrawnHome>();
  private readonly listeners = new Set<() => void>();
  /** Drawing failed, so moments fall back to a plain picture. */
  failed = false;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  get started() {
    return this.drawn.size > 0;
  }
  /** The Home of a moment, or until that is drawn one with the same arrangement. */
  find(id: string) {
    return this.exact(id) ?? this.near.get(id);
  }
  exact(id: string) {
    const key = this.keys.get(id);
    return key === undefined ? undefined : this.drawn.get(key);
  }
  /** Lets a moment show another one with the same arrangement for now. */
  lend(id: string, layout: string) {
    const home = this.layouts.get(layout);
    if (!home) return false;
    this.near.set(id, home);
    this.tell();
    return true;
  }
  /** Uses a Home that is drawn already for one more moment. */
  share(id: string, key: string) {
    if (!this.drawn.has(key)) return false;
    this.keys.set(id, key);
    this.tell();
    return true;
  }
  keep({ id, key, layout }: HomeJob, desktop: HTMLElement, clock?: ClockRoom) {
    const home = { desktop, layout, clock };
    this.drawn.set(key, home);
    if (!this.layouts.has(layout)) this.layouts.set(layout, home);
    this.share(id, key);
  }
  fail() {
    this.failed = true;
    this.tell();
  }
  private tell() {
    for (const listener of this.listeners) listener();
  }
}
