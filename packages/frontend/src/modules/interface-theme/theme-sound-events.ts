import type { SoundName } from '@runtipi/common/schemas/theme/registry';

const listeners = new Set<(event: SoundName) => void>();
/** A session begins before the sounds of its account are there. They catch up on these when they come soon enough. */
const patience = 6000;
let early: { event: SoundName; at: number }[] = [];

export function publishThemeSound(event: SoundName) {
  if (event === 'session.login' || event === 'session.startup') early = [...early.slice(-1), { event, at: Date.now() }];
  for (const listener of listeners) listener(event);
}

export function subscribeThemeSound(listener: (event: SoundName) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function takeEarlySounds() {
  const events = early.filter(({ at }) => Date.now() - at < patience).map(({ event }) => event);
  early = [];
  return events;
}
