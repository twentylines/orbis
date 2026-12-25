import type { SoundName } from '@runtipi/common/schemas/theme/registry';

const listeners = new Set<(event: SoundName) => void>();

export function publishThemeSound(event: SoundName) {
  for (const listener of listeners) listener(event);
}

export function subscribeThemeSound(listener: (event: SoundName) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
